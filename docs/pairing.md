# Pairing and recovery

1. Connect the laptop and Android phone to the same private Wi-Fi. Open **Local Transfer** on Windows and go to **Connection**.
2. Transfer only the public `LocalTransfer-CA.crt` file from your laptop to your phone using a USB cable or another trusted method. In Android Settings, search for **Install a certificate**, choose **CA certificate**, and select that file. Exact labels vary by Android version. Keep the certificate private key on the laptop.
3. On the laptop, generate a fresh QR code. Scan it with Android's Camera app and open the link in Chrome. The code lasts three minutes and can be used once. The browser session lasts 30 days and can be revoked from the laptop.
4. To install it, use Chrome's **Install app** or **Add to Home screen** option. Reopen that shortcut to reconnect. Your router can reserve the laptop's IP so the saved address remains stable.

If Android cannot reach the laptop, make sure the Windows network profile is Private, the router's guest isolation is off for the networks you are using, and the laptop is awake. If Windows Firewall blocks Caddy, allow incoming TCP port 8443 for the app on the **Private** network profile with **Local subnet** as the remote address scope. Avoid adding a router port forward. If multiple network adapters are active, the launcher accepts `--bind <laptop-LAN-IP>`.

## Backup and restore

Stop Local Transfer and wait for its processes to exit. Back up both your chosen library folder and the PostgreSQL cluster in `%LOCALAPPDATA%\LocalTransfer\postgres` together. Keep a matching copy of `postgres-password` and `library.json`. Protect the backup as private data. A stopped cluster copy requires the same PostgreSQL major version when restoring. Restore into a stopped host. If the library path changes, update `library.json` before launching again.

Keep an encrypted backup of the Caddy data directory if you need to retain the same certificate when moving to another laptop. Treat that directory like a password because it contains the CA private key. If you start with a new certificate, remove the old Local Transfer CA from your devices, install the new one, and pair again.
