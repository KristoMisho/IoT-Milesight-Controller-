// ==========================================================================
// UC50x (LTE) - decoder per il nodo "Code" di un workflow Beaver IoT
//
// INPUT ARGUMENT da definire nel nodo:
//     payload   <- uscita "payload" del nodo MQTT listener (Encoding = Base64)
//
// Questo codice e' il CORPO di una funzione: Beaver lo racchiude in (()=>{ ... })()
// e si aspetta un "return" finale con un oggetto. Gli Output Variables del nodo
// devono avere gli stessi nomi (e tipi) delle chiavi restituite.
// ==========================================================================

const HEADER_LEN = 86;   // byte di intestazione prima dei dati

// dimensione in byte del dato Modbus, in base al codice del tipo (da PDF Milesight)
const MODBUS_SIZE = { 0: 1, 1: 1, 2: 2, 18: 2, 3: 2, 19: 2, 4: 4, 20: 4, 6: 4, 22: 4, 133: 4, 135: 4 };
const MODBUS_SIGNED = [18, 19, 20, 22];   // 0x12 0x13 0x14 0x16

// ---------- funzioni di aiuto ----------

function base64ToBytes(b64) {
    // 4 caratteri base64 = 3 byte: un ciclo ogni 4 caratteri (il motore limita le istruzioni eseguite)
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const clean = String(b64).replace(/[^A-Za-z0-9+/]/g, "");
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
        const c2 = i + 2 < clean.length;
        const c3 = i + 3 < clean.length;
        const n = (chars.indexOf(clean[i]) << 18) | (chars.indexOf(clean[i + 1]) << 12) |
                  ((c2 ? chars.indexOf(clean[i + 2]) : 0) << 6) | (c3 ? chars.indexOf(clean[i + 3]) : 0);
        out.push((n >> 16) & 0xff);
        if (c2) out.push((n >> 8) & 0xff);
        if (c3) out.push(n & 0xff);
    }
    return out;
}

function hexTextToBytes(hex) {
    const pairs = String(hex).replace(/[^0-9A-Fa-f]/g, "").match(/../g) || [];
    return pairs.map(function (p) { return parseInt(p, 16); });
}

function ascii(arr) {
    return String.fromCharCode.apply(null, arr).replace(/\0/g, "").trim();
}

function version(arr) {            // "0101" -> "V1.1"
    const s = ascii(arr);
    const major = parseInt(s.substring(0, 2), 10);
    const minor = parseInt(s.substring(2, 4), 10);
    return isNaN(major) || isNaN(minor) ? s : "V" + major + "." + minor;
}

function u16be(a, i) { return a[i] * 256 + a[i + 1]; }

function uintLE(a, i, n) {         // numero senza segno little-endian di n byte
    let v = 0;
    for (let k = n - 1; k >= 0; k--) v = v * 256 + a[i + k];
    return v;
}

function float16(a, i) {           // float a 16 bit little-endian
    const bits = (a[i + 1] << 8) | a[i];
    const sign = bits >> 15 ? -1 : 1;
    const e = (bits >> 10) & 0x1f;
    const m = bits & 0x3ff;
    let v;
    if (e === 0) v = sign * Math.pow(2, -14) * (m / 1024);
    else if (e === 0x1f) v = m ? NaN : sign * Infinity;
    else v = sign * Math.pow(2, e - 15) * (1 + m / 1024);
    return Math.round(v * 1000) / 1000;
}

function float32(a, i) {           // float a 32 bit little-endian
    const bits = uintLE(a, i, 4);
    const sign = bits >= 2147483648 ? -1 : 1;
    const e = Math.floor(bits / 8388608) % 256;
    const m = bits % 8388608;
    let v;
    if (e === 0) v = sign * Math.pow(2, -126) * (m / 8388608);
    else if (e === 255) v = m ? NaN : sign * Infinity;
    else v = sign * Math.pow(2, e - 127) * (1 + m / 8388608);
    return Math.round(v * 10000) / 10000;
}

function modbusValue(dtype, a, i, size) {
    if (dtype === 133 || dtype === 135) return float32(a, i);        // 0x85, 0x87
    let v = uintLE(a, i, size);
    if (MODBUS_SIGNED.indexOf(dtype) >= 0) {
        const max = Math.pow(2, 8 * size);
        if (v >= max / 2) v -= max;
    }
    return v;
}

function utc(ts) {
    return new Date(ts * 1000).toISOString().replace(".000Z", "Z");
}

// ---------- 1) da base64 ai byte del pacchetto ----------

let bytes = base64ToBytes(payload);
// se il dispositivo pubblica il pacchetto come TESTO esadecimale ("0200010..."),
// dopo la decodifica base64 si ottengono i codici dei caratteri: li riconvertiamo
if (bytes.length >= 2 && bytes[0] === 0x30 && bytes[1] === 0x32) {
    bytes = hexTextToBytes(String.fromCharCode.apply(null, bytes));
}
if (bytes.length < HEADER_LEN || bytes[0] !== 0x02) {
    throw new Error("Pacchetto UC50x non valido: " + bytes.length + " byte");
}

// ---------- 2) intestazione ----------

const result = {
    start_flag: bytes[0],
    packet_id: u16be(bytes, 1),
    packet_length: u16be(bytes, 3),
    flag: bytes[5],
    frame_counter: u16be(bytes, 6),
    protocol_version: bytes[8],
    firmware_version: version(bytes.slice(9, 13)),
    hardware_version: version(bytes.slice(13, 17)),
    sn: ascii(bytes.slice(17, 33)),
    imei: ascii(bytes.slice(33, 48)),
    imsi: ascii(bytes.slice(48, 63)),
    iccid: ascii(bytes.slice(63, 83)),
    signal_asu: bytes[83],
    data_length: u16be(bytes, 84)
};

// ---------- 3) dati: sequenza di blocchi canale + tipo + valore ----------

const body = bytes.slice(HEADER_LEN, HEADER_LEN + result.data_length);
const records = [];
let rec = null;
let i = 0;

while (i + 1 < body.length) {
    const ch = body[i];
    const ty = body[i + 1];
    i += 2;

    if (ty === 0xef && (ch === 0x07 || ch === 0x20)) {            // timestamp: nuovo report
        rec = { _ts: uintLE(body, i, 4) };
        records.push(rec);
        i += 4;
        continue;
    }
    if (rec === null) { rec = { _ts: null }; records.push(rec); }

    if (ch === 0x01 && ty === 0x75) {                             // batteria %
        rec.battery = body[i]; i += 1;
    } else if ((ch === 0x03 || ch === 0x04) && ty === 0x00) {     // GPIO ingresso
        rec["gpio_input_" + (ch - 2)] = body[i] === 1; i += 1;
    } else if ((ch === 0x03 || ch === 0x04) && ty === 0x01) {     // GPIO uscita
        rec["gpio_output_" + (ch - 2)] = body[i] === 1; i += 1;
    } else if ((ch === 0x03 || ch === 0x04) && ty === 0xc8) {     // GPIO contatore
        rec["gpio_counter_" + (ch - 2)] = uintLE(body, i, 4); i += 4;
    } else if ((ch === 0x05 || ch === 0x06) && ty === 0xf1) {     // analogico, report normale
        const n = ch - 4;
        const t = body[i]; i += 1;
        rec["analog_input_" + n + "_type"] = (t === 0x04 || t === 0x06) ? 0 : 1;
        rec["analog_input_" + n] = float16(body, i); i += 2;
        if (t === 0x06 || t === 0x07) {                           // con min, max, avg
            rec["analog_input_" + n + "_min"] = float16(body, i);
            rec["analog_input_" + n + "_max"] = float16(body, i + 2);
            rec["analog_input_" + n + "_avg"] = float16(body, i + 4);
            i += 6;
        }
    } else if ((ch === 0x85 || ch === 0x86) && ty === 0xf1) {     // allarme di soglia analogico
        const n = ch - 0x84;
        const t = body[i]; i += 1;
        rec["analog_input_" + n + "_type"] = t === 0x04 ? 0 : 1;
        rec["analog_input_" + n] = float16(body, i);
        rec["analog_input_" + n + "_alarm"] = 1;
        i += 3;
    } else if ((ch === 0x95 || ch === 0x96) && ty === 0xf1) {     // allarme di variazione analogico
        const n = ch - 0x94;
        const t = body[i]; i += 1;
        rec["analog_input_" + n + "_type"] = t === 0x04 ? 0 : 1;
        rec["analog_input_" + n] = float16(body, i);
        rec["analog_input_" + n + "_change"] = float16(body, i + 2);
        rec["analog_input_" + n + "_alarm"] = 2;
        i += 5;
    } else if ((ch === 0xb5 || ch === 0xb6) && ty === 0xf1) {     // errore analogico
        rec["analog_input_" + (ch - 0xb4) + "_error"] = body[i]; i += 1;
    } else if (ch === 0x08 && ty === 0xf2) {                      // SDI-12
        const len = body[i + 1];
        const item = (body[i] + 1) + ":" + ascii(body.slice(i + 2, i + 2 + len));
        rec.sid12 = rec.sid12 ? rec.sid12 + " | " + item : item;
        i += 2 + len;
    } else if (ch === 0xb8 && ty === 0xf2) {                      // errore SDI-12
        const c = String(body[i] + 1);
        rec.sdi12_error = rec.sdi12_error ? rec.sdi12_error + "," + c : c;
        i += 2;
    } else if (ch === 0x09 && ty === 0xf3) {                      // Modbus, report normale
        const m = body[i], d = body[i + 1]; i += 2;
        const size = MODBUS_SIZE[d];
        if (size === undefined) break;
        rec["modbus_chn_" + (m + 1)] = modbusValue(d, body, i, size); i += size;
    } else if (ch === 0x89 && ty === 0xf3) {                      // Modbus, allarme di soglia
        const m = body[i], d = body[i + 1]; i += 2;
        const size = MODBUS_SIZE[d];
        if (size === undefined) break;
        rec["modbus_chn_" + (m + 1)] = modbusValue(d, body, i, size);
        rec["modbus_chn_" + (m + 1) + "_alarm"] = 1;
        i += size + 1;
    } else if (ch === 0x99 && ty === 0xf3) {                      // Modbus, allarme di variazione
        const m = body[i], d = body[i + 1]; i += 2;
        const size = MODBUS_SIZE[d];
        if (size === undefined) break;
        rec["modbus_chn_" + (m + 1)] = modbusValue(d, body, i, size);
        rec["modbus_chn_" + (m + 1) + "_change"] = modbusValue(d, body, i + size, size);
        rec["modbus_chn_" + (m + 1) + "_alarm"] = 2;
        i += 2 * size + 1;
    } else if (ch === 0xb9 && ty === 0xf3) {                      // errore Modbus
        rec["modbus_chn_" + (body[i] + 1) + "_error"] = true; i += 2;
    } else {
        break;                                                    // canale sconosciuto: mi fermo
    }
}

// ---------- 4) un solo oggetto in uscita: il valore piu' recente di ogni campo ----------
// (un pacchetto puo' contenere piu' report; i report vanno dal piu' vecchio al piu' recente)

records.sort(function (a, b) { return (a._ts === null ? 0 : a._ts) - (b._ts === null ? 0 : b._ts); });
for (let r = 0; r < records.length; r++) {
    for (const key in records[r]) {
        if (key === "_ts") {
            if (records[r]._ts !== null) {
                result.report_timestamp = records[r]._ts;
                result.report_time = utc(records[r]._ts);
            }
        } else {
            result[key] = records[r][key];
        }
    }
}

return result;
