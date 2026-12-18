# Notfallpaket: Websites auf einem anderen Rechner betreiben

Dieses Paket enthält alles, um das Simulations-Backend von **mujocoweb** (MuJoCo,
Isaac Lab, Environment Builder, Tunnel) auf einem anderen Rechner zu starten,
dazu den kompletten Code von **AIbot**. API-Schlüssel sind absichtlich nicht
enthalten; das Einrichtungsskript fragt sie ab.

## Was läuft wo?

| Teil | Wo es läuft | Braucht den PC? |
| --- | --- | --- |
| mujocoweb-Website und KI-Chat | Vercel | nein, läuft immer |
| AIbot (komplett) | Vercel | nein, läuft immer |
| Simulationen, Isaac-Viewer, Training, Environment Builder | PC mit NVIDIA-GPU | **ja**, dafür ist dieses Paket |

## Auf dem neuen Rechner

Voraussetzungen: Ubuntu 22.04 oder 24.04, Internet. Für Isaac Lab zusätzlich
eine NVIDIA-RTX-Grafikkarte mit installiertem Treiber (`nvidia-smi` muss
funktionieren). Ohne GPU läuft nur MuJoCo, auf der CPU.

1. Die ZIP-Datei aus Google Drive herunterladen und entpacken.
2. Ein Terminal im entpackten Ordner öffnen und starten:

   ```bash
   ./einrichten.sh
   ```

3. Das Skript fragt zwischendurch:
   - einmal nach deinem Ubuntu-Passwort (für Pakete und Autostart),
   - nach dem **Anthropic-API-Schlüssel** (aus console.anthropic.com; Enter überspringt),
   - ggf. nach einer **GitHub-Anmeldung** im Browser (der Tunnel veröffentlicht
     seine Adresse per git push, damit die Website ihn findet).
4. Warten. Mit Isaac Lab dauert das lange (Isaac Sim lädt mehrere GB).
5. Nach etwa einer Minute nutzt https://mujocoweb.vercel.app den neuen Rechner.

Das Skript darf mehrfach laufen; was schon erledigt ist, wird übersprungen.

Der Environment Builder braucht danach einmal ein neues Passwort: im Terminal
`touch ~/.local/share/mujocoweb-builder/allow-setup` ausführen und auf der
Website im Reiter „Environment Builder“ ein Passwort festlegen.

## Wenn der alte PC wieder läuft

Immer nur **ein** Rechner sollte den Tunnel betreiben, sonst überschreiben sie
sich gegenseitig die Adresse. Auf dem Rechner, der nicht mehr gebraucht wird:

```bash
systemctl --user stop mujocoweb-quick-tunnel mujocoweb-backend mujocoweb-isaac
systemctl --user disable mujocoweb-quick-tunnel mujocoweb-backend mujocoweb-isaac
```

Änderungen, die auf dem Ersatzrechner entstanden sind (z. B. durch den
Environment Builder), vorher dort committen und pushen, dann auf dem alten PC
`git pull` in beiden Projektordnern.

## AIbot auf einem anderen Rechner weiterentwickeln

AIbot läuft vollständig auf Vercel und braucht keinen eigenen Rechner. Der Code
liegt nach dem Einrichten in `~/WebstormProjects/AIbot` (oder direkt von
https://github.com/Paul44444/AIbot klonen). Zum Weiterentwickeln:

```bash
cd ~/WebstormProjects/AIbot
npm install
npx vercel link          # mit dem Projekt "aibot1" verbinden
npx vercel env pull      # nicht vertrauliche Variablen holen
npm run dev
```

Ein `git push` auf `main` veröffentlicht die Änderung wie gewohnt über Vercel.

## Inhalt des Pakets

- `repos/` – die drei Projekte mit ganzem Git-Verlauf und lokalen, noch nicht
  committeten Änderungen; das Backend inklusive Trainings-Checkpoints.
- `daten/` – 3D-Modellbibliothek, gespeicherte Szenen und Demos. Nicht enthalten
  sind die vortrainierten Greifmodelle (`~/.local/share/mujocoweb/pretrained`,
  ca. 8 GB, nur für den GraspGenX-Task); sie müssen bei Bedarf neu geladen werden.
- `umgebungen/` – Paketlisten der Python-Umgebungen, Isaac-Lab-Version und
  eigene Isaac-Lab-Änderungen.
- `systemd/` – die Dienste (Backend, Isaac-Viewer, Tunnel).
- `SCHLUESSEL-NAMEN.txt` – welche Schlüssel es auf dem alten PC gab (nur Namen).

Ein neues Paket erstellen (am besten vor jeder Reise):

```bash
~/WebstormProjects/mujocoweb/scripts/notfallpaket/erstellen.sh
```
