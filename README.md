# IoT-Milesight-Controller-
# Codice sorgente — Tesi IoT (Milesight)

Questa repository raccoglie tre file di codice sorgente relativi all'integrazione e alla gestione dei dispositivi IoT:

1. **ThingsBoard Rule Chain (`rule_chain_uc50x...`)**
   Automatizza il processo di provisioning e la gestione dei comandi di uplink e downlink per i dispositivi **UC-50X**.

2. **Bridge Python UDP → MQTT (`bridge_script.py`)**
   Script in ascolto sulla porta **5000** che intercetta i pacchetti inviati tramite protocollo **UDP** e ripubblica oggetti **JSON** già decodificati sul broker di **Beaver IoT** tramite protocollo **MQTT**.

3. **Workflow Beaver IoT — Nodo Code (`beaver_iot_code_node...`)**
   Codice pensato per essere usato all'interno di un nodo *Code* del workflow di **Beaver IoT** per aggirare un problema sul formato dei pacchetti in entrata. Risulta però **inefficace** perché `embeddedBroker` di Beaver IoT esegue una doppia codifica da **Base64** a **UTF-8** sul pacchetto in entrata, corrompendo i dati.
