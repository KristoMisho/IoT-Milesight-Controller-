import socket, json, logging, struct, datetime


# CONFIGURAZIONE
UDP_PORT  = 5000
MQTT_HOST = "127.0.0.1"
MQTT_PORT = 1883
MQTT_USER = "mqtt@default"
MQTT_PASSWORD = "*****************" //  copia qui la password di Beaver-IoT




# PIU' DISPOSITIVI SULLA STESSA PORTA
# Ogni pacchetto contiene il numero di serie (SN) del dispositivo che lo
# ha spedito: e' quello il "segnaposto" che identifica il mittente e che
# diventa il device_id in Beaver.


DEVICES = {
    "*************": "UC501", // immetti  il SN
    "*************": "UC502", // immetti  il SN
}

DEVICE_TOPICS = {
    "*************": "beaver-iot/mqtt@default/mqtt-device/uc/*************/uplink",  // immetti il SN
    "*************": "beaver-iot/mqtt@default/mqtt-device/uc/*************/uplink",  // immetti il SN
}
ALLOWED_ONLY = False



HEADER_LEN = 86   # byte di intestazione prima dei dati

# dimensione del dato Modbus in byte, in base al "data type" del documento
MODBUS_SIZE = {0x00: 1, 0x01: 1, 0x02: 2, 0x12: 2, 0x03: 2, 0x13: 2,
               0x04: 4, 0x14: 4, 0x06: 4, 0x16: 4, 0x85: 4, 0x87: 4}
MODBUS_SIGNED = {0x12, 0x13, 0x14, 0x16}


def _ascii(raw: bytes) -> str:
    return raw.decode("ascii", errors="replace").replace("\x00", "").strip()


def _version(raw: bytes) -> str:
    s = _ascii(raw)                      
    try:
        return f"V{int(s[:2])}.{int(s[2:])}"
    except ValueError:
        return s


def _f16(raw: bytes) -> float:
    return round(struct.unpack("<e", raw)[0], 3)


def _utc(ts: int) -> str:
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _modbus_value(dtype: int, raw: bytes):
    if dtype in (0x85, 0x87):            # float32
        return round(struct.unpack("<f", raw)[0], 4)
    return int.from_bytes(raw, "little", signed=dtype in MODBUS_SIGNED)


def decode_uc50x(data: bytes):
    """Restituisce (campi_intestazione, lista_di_report)."""
    if len(data) < HEADER_LEN or data[0] != 0x02:
        raise ValueError("pacchetto non valido (intestazione)")
       #costanti del protocollo, che si porta dietro ad ogni invio del pacchetto
    header = {
        "start_flag":       data[0],
        "packet_id":        int.from_bytes(data[1:3], "big"),
        "packet_length":    int.from_bytes(data[3:5], "big"),
        "flag":             data[5],
        "frame_counter":    int.from_bytes(data[6:8], "big"),
        "protocol_version": data[8],
        "firmware_version": _version(data[9:13]),
        "hardware_version": _version(data[13:17]),
        "sn":               _ascii(data[17:33]),
        "imei":             _ascii(data[33:48]),
        "imsi":             _ascii(data[48:63]),
        "iccid":            _ascii(data[63:83]),
        "signal_asu":       data[83],
        "data_length":      int.from_bytes(data[84:86], "big"),
    }
    body = data[86:86 + header["data_length"]]
    if len(body) < header["data_length"]:
        logging.warning(f"{header['sn']}: dati troncati ({len(body)} di {header['data_length']} byte)")

    records, rec, i = [], None, 0
    try:
        while i + 1 < len(body):
            ch, ty = body[i], body[i + 1]
            i += 2

            # timestamp: inizia un nuovo report (0x20 = dato storico)
            if ty == 0xEF and ch in (0x07, 0x20):
                rec = {"_ts": int.from_bytes(body[i:i + 4], "little")}
                records.append(rec)
                i += 4
                continue
            if rec is None:                       # dati senza timestamp
                rec = {"_ts": None}
                records.append(rec)

            if (ch, ty) == (0x01, 0x75):                      # batteria %
                rec["battery"] = body[i]; i += 1

            elif ch in (0x03, 0x04) and ty == 0x00:           # GPIO ingresso digitale
                rec[f"gpio_input_{ch-2}"] = bool(body[i]); i += 1
            elif ch in (0x03, 0x04) and ty == 0x01:           # GPIO uscita digitale
                rec[f"gpio_output_{ch-2}"] = bool(body[i]); i += 1
            elif ch in (0x03, 0x04) and ty == 0xC8:           # GPIO contatore
                rec[f"gpio_counter_{ch-2}"] = int.from_bytes(body[i:i + 4], "little"); i += 4

            elif ch in (0x05, 0x06) and ty == 0xF1:           # analogico, report normale
                n = ch - 4
                ai_type = body[i]; i += 1
                rec[f"analog_input_{n}_type"] = 0 if ai_type in (0x04, 0x06) else 1
                rec[f"analog_input_{n}"] = _f16(body[i:i + 2]); i += 2
                if ai_type in (0x06, 0x07):                   # con regola di allarme: min, max, avg
                    rec[f"analog_input_{n}_min"] = _f16(body[i:i + 2])
                    rec[f"analog_input_{n}_max"] = _f16(body[i + 2:i + 4])
                    rec[f"analog_input_{n}_avg"] = _f16(body[i + 4:i + 6])
                    i += 6

            elif ch in (0x85, 0x86) and ty == 0xF1:           # allarme di soglia analogico
                n = ch - 0x84
                ai_type = body[i]; i += 1
                rec[f"analog_input_{n}_type"] = 0 if ai_type == 0x04 else 1
                rec[f"analog_input_{n}"] = _f16(body[i:i + 2])
                rec[f"analog_input_{n}_alarm"] = 1
                i += 3                                        # 2 valore + 1 flag

            elif ch in (0x95, 0x96) and ty == 0xF1:           # allarme di variazione analogico
                n = ch - 0x94
                ai_type = body[i]; i += 1
                rec[f"analog_input_{n}_type"] = 0 if ai_type == 0x04 else 1
                rec[f"analog_input_{n}"] = _f16(body[i:i + 2])
                rec[f"analog_input_{n}_change"] = _f16(body[i + 2:i + 4])
                rec[f"analog_input_{n}_alarm"] = 2
                i += 5                                        # 2 valore + 2 variazione + 1 flag

            elif ch in (0xB5, 0xB6) and ty == 0xF1:           # errore analogico
                rec[f"analog_input_{ch-0xB4}_error"] = body[i]   # 0 = errore di lettura, 1 = fuori scala
                i += 1

            elif (ch, ty) == (0x08, 0xF2):                    # SDI-12 (testo ASCII)
                sdi_ch, n = body[i], body[i + 1]
                text = _ascii(body[i + 2:i + 2 + n])
                prev = rec.get("sid12")
                item = f"{sdi_ch + 1}:{text}"
                rec["sid12"] = f"{prev} | {item}" if prev else item
                i += 2 + n

            elif (ch, ty) == (0xB8, 0xF2):                    # errore SDI-12: canale + 00
                prev = rec.get("sdi12_error")
                item = str(body[i] + 1)
                rec["sdi12_error"] = f"{prev},{item}" if prev else item
                i += 2

            elif (ch, ty) == (0x09, 0xF3):                    # Modbus, report normale
                mch, dtype = body[i], body[i + 1]; i += 2
                size = MODBUS_SIZE[dtype]
                rec[f"modbus_chn_{mch + 1}"] = _modbus_value(dtype, body[i:i + size]); i += size

            elif (ch, ty) == (0x89, 0xF3):                    # Modbus, allarme di soglia (+01)
                mch, dtype = body[i], body[i + 1]; i += 2
                size = MODBUS_SIZE[dtype]
                rec[f"modbus_chn_{mch + 1}"] = _modbus_value(dtype, body[i:i + size])
                rec[f"modbus_chn_{mch + 1}_alarm"] = 1
                i += size + 1

            elif (ch, ty) == (0x99, 0xF3):                    # Modbus, allarme di variazione (+00)
                mch, dtype = body[i], body[i + 1]; i += 2
                size = MODBUS_SIZE[dtype]
                rec[f"modbus_chn_{mch + 1}"] = _modbus_value(dtype, body[i:i + size])
                rec[f"modbus_chn_{mch + 1}_change"] = _modbus_value(dtype, body[i + size:i + 2 * size])
                rec[f"modbus_chn_{mch + 1}_alarm"] = 2
                i += 2 * size + 1

            elif (ch, ty) == (0xB9, 0xF3):                    # errore Modbus: canale + 00
                rec[f"modbus_chn_{body[i] + 1}_error"] = True
                i += 2

            else:
                logging.warning(f"{header['sn']}: canale sconosciuto {ch:02x} {ty:02x}, interrompo la decodifica")
                break
    except (IndexError, KeyError, struct.error) as e:
        logging.warning(f"{header['sn']}: dati non leggibili ({type(e).__name__}: {e}); uso quelli letti finora")

    records.sort(key=lambda r: (r["_ts"] is None, r["_ts"] or 0))   # dal piu' vecchio al piu' recente
    return header, records


def build_messages(data: bytes, source_ip: str):
    """Trasforma un pacchetto UDP in una lista di messaggi JSON (uno per report)."""
    header, records = decode_uc50x(data)
    sn = header["sn"]
    if ALLOWED_ONLY and sn not in DEVICES:
        logging.warning(f"Dispositivo {sn} ({source_ip}) non elencato in DEVICES: scartato")
        return []

    base = {
        "device_id": sn,                                   # identifica il mittente
        "device_name": DEVICES.get(sn, f"UC50x-{sn}"),
        "source_ip": source_ip,
        **{k: v for k, v in header.items() if k != "sn"},
        "sn": sn,
    }
    messages = []
    for rec in (records or [{}]):                          # anche un pacchetto senza dati aggiorna l'intestazione
        rec = dict(rec)
        ts = rec.pop("_ts", None)
        msg = dict(base)
        if ts is not None:
            msg["report_timestamp"] = ts
            msg["report_time"] = _utc(ts)
        msg.update(rec)
        messages.append(msg)
    return messages



# PROGRAMMA PRINCIPALE

def main():
    import paho.mqtt.client as mqtt

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
    client.username_pw_set(MQTT_USER, MQTT_PASSWORD)
    client.reconnect_delay_set(min_delay=1, max_delay=30)
    client.on_connect = lambda c, u, f, rc, p: logging.info(f"MQTT connesso: {rc}")
    client.connect(MQTT_HOST, MQTT_PORT, 60)
    client.loop_start()

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(("0.0.0.0", UDP_PORT))
    logging.info(f"In ascolto su UDP {UDP_PORT}")

    while True:
        try:
            data, addr = sock.recvfrom(2048)
            logging.info(f"Pacchetto da {addr[0]}:{addr[1]} ({len(data)} byte)")
            for msg in build_messages(data, addr[0]):
                payload = json.dumps(msg)
                topic = DEVICE_TOPICS.get(msg["device_id"],)
                logging.info(f"[{msg['device_id']}] JSON inviato: {payload}")
                client.publish(topic, payload, qos=1)
        except Exception as e:
            logging.error(f"Errore: {e}")


if __name__ == "__main__":
    main()
