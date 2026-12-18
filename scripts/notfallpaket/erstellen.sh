#!/usr/bin/env bash
# Erstellt das Notfallpaket: alles, was nötig ist, um mujocoweb (und AIbot)
# auf einem anderen Rechner wieder zu betreiben. API-Schlüssel und andere
# Geheimnisse kommen NICHT hinein; einrichten.sh fragt sie ab.
#
# Aufruf:   ./scripts/notfallpaket/erstellen.sh [Zielordner]
# Ergebnis: <Zielordner>/websites-notfallpaket-<Datum>.zip  (zum Hochladen in Google Drive)
set -euo pipefail

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:-$HOME/Notfallpaket}"
STAMP="$(date +%Y-%m-%d)"
NAME="websites-notfallpaket-$STAMP"
WORK="$TARGET/$NAME"

BACKEND=/home/paul/PycharmProjects/dapg
FRONTEND=/home/paul/WebstormProjects/mujocoweb
AIBOT=/home/paul/Downloads/aibot1/aibot1/aibot1
ISAACLAB=/home/paul/IsaacLab
CONDA=/home/paul/miniconda3

rm -rf "$WORK"
mkdir -p "$WORK"/{repos,daten,umgebungen,systemd}
echo "Packe nach $WORK"

# Ausschlüsse für alle Projektordner: Geheimnisse, Abhängigkeiten, Build-Ausgaben, Logs.
COMMON_EXCLUDES=(
    --exclude=node_modules --exclude=dist --exclude=__pycache__ --exclude='*.pyc'
    --exclude=.env --exclude='.env.*' --exclude=.aws --exclude=.vercel
    --exclude='cloudflared-linux-amd64*' --exclude=logs --exclude=outputs
)

pack_repo() {  # Name, Ordner
    echo "  Repo $1 …"
    tar -C "$(dirname "$2")" "${COMMON_EXCLUDES[@]}" -czf "$WORK/repos/$1.tar.gz" "$(basename "$2")"
    git -C "$2" rev-parse HEAD > "$WORK/repos/$1.commit"
    git -C "$2" remote get-url origin > "$WORK/repos/$1.remote" 2>/dev/null || true
}
# Mit .git-Verlauf, lokalen Änderungen und Trainings-Checkpoints (web_training_runs).
pack_repo backend "$BACKEND"
pack_repo mujocoweb "$FRONTEND"
pack_repo aibot "$AIBOT"

echo "  Isaac Lab (Version und eigene Änderungen) …"
git -C "$ISAACLAB" rev-parse HEAD > "$WORK/umgebungen/isaaclab.commit"
git -C "$ISAACLAB" diff > "$WORK/umgebungen/isaaclab-aenderungen.patch"

echo "  Daten (3D-Modelle, Szenen, Demos) …"
[[ -d /home/paul/Desktop/3Dmodels ]] && tar -C /home/paul/Desktop -czf "$WORK/daten/3Dmodels.tar.gz" 3Dmodels
# Nur Szenen und Demos; die vortrainierten Modelle (pretrained, mehrere GB) lassen sich neu laden.
tar -C /home/paul/.local/share --ignore-failed-read -czf "$WORK/daten/local-share.tar.gz" \
    mujocoweb-scenes mujocoweb/demos 2>/dev/null || true

echo "  Python-Umgebungen (Paketlisten) …"
"$CONDA/bin/conda" env export -n dapg38 --no-builds > "$WORK/umgebungen/dapg38.yml"
"$CONDA/envs/env_isaaclab1/bin/python" --version > "$WORK/umgebungen/env_isaaclab1-python.txt" 2>&1
"$CONDA/envs/env_isaaclab1/bin/pip" freeze --exclude-editable > "$WORK/umgebungen/env_isaaclab1-pip.txt"
{
    echo "Erstellt: $(date)"
    echo "System: $(lsb_release -ds 2>/dev/null)"
    nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null | sed 's/^/GPU: /'
} > "$WORK/umgebungen/quellrechner.txt"

echo "  Dienste (systemd) …"
cp -r /home/paul/.config/systemd/user/mujocoweb-* "$WORK/systemd/"

echo "  Liste der benötigten Schlüssel (nur Namen) …"
{
    echo "# Diese Werte fragt einrichten.sh ab. Sie stehen NICHT im Paket."
    for file in "$BACKEND/.env" /home/paul/WebstormProjects/aibot1/.env; do
        [[ -f "$file" ]] && sed -nE 's/^([A-Z_][A-Z0-9_]*)=.*/\1/p' "$file"
    done | sort -u
} > "$WORK/SCHLUESSEL-NAMEN.txt"

cp "$HERE/einrichten.sh" "$HERE/ANLEITUNG.md" "$WORK/"
chmod +x "$WORK/einrichten.sh"

echo "Erstelle ZIP …"
rm -f "$TARGET/$NAME.zip"
(cd "$TARGET" && zip -q -0 -r "$NAME.zip" "$NAME")
rm -rf "$WORK"
du -h "$TARGET/$NAME.zip"
echo "Fertig. Lade $TARGET/$NAME.zip in Google Drive hoch."
