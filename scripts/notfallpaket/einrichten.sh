#!/usr/bin/env bash
# Richtet mujocoweb (Simulations-Backend, Isaac-Lab-Viewer, Tunnel) und AIbot
# auf einem neuen Ubuntu-Rechner ein. Im entpackten Notfallpaket ausführen:
#
#     ./einrichten.sh
#
# Das Skript kann gefahrlos mehrfach laufen; erledigte Schritte werden übersprungen.
set -euo pipefail

PACKAGE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
CONDA=/home/paul/miniconda3

step() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33m    Achtung: %s\033[0m\n' "$*"; }

# --- 1. Pfade ---------------------------------------------------------------
# Der Code verwendet feste Pfade unter /home/paul. Auf einem Rechner mit
# anderem Benutzernamen zeigt /home/paul einfach auf das eigene Home.
step "Pfade prüfen"
if [[ "$HOME" != "/home/paul" ]]; then
    if [[ -e /home/paul ]]; then
        warn "/home/paul existiert, gehört aber nicht dir. Am einfachsten einen Benutzer 'paul' anlegen und das Skript als dieser Benutzer starten."
        exit 1
    fi
    note "Dein Home ist $HOME. Ich lege /home/paul als Verweis darauf an (braucht einmal dein Passwort)."
    sudo ln -s "$HOME" /home/paul
fi

# --- 2. Grundpakete ---------------------------------------------------------
step "Grundpakete installieren (git, unzip, curl, build-essential, OpenGL)"
sudo apt-get update -qq
sudo apt-get install -y -qq git curl unzip build-essential libgl1 libegl1 libglu1-mesa libosmesa6 >/dev/null

HAS_GPU=0
if command -v nvidia-smi >/dev/null && nvidia-smi >/dev/null 2>&1; then
    HAS_GPU=1
    note "NVIDIA-GPU gefunden: $(nvidia-smi --query-gpu=name --format=csv,noheader | head -1)"
else
    warn "Keine NVIDIA-GPU gefunden. Isaac Lab läuft dann nicht; MuJoCo läuft auf der CPU (langsamer)."
fi

# --- 3. Projekte und Daten --------------------------------------------------
unpack_repo() {  # Name, Zielordner
    local target="$2"
    if [[ -d "$target/.git" ]]; then
        note "$target ist schon da, übersprungen."
        return
    fi
    mkdir -p "$(dirname "$target")"
    local tmp
    tmp="$(mktemp -d)"
    tar -C "$tmp" -xzf "$PACKAGE/repos/$1.tar.gz"
    mv "$tmp"/* "$target"
    rmdir "$tmp"
    note "$1 → $target"
}
step "Projekte auspacken"
unpack_repo backend /home/paul/PycharmProjects/dapg
unpack_repo mujocoweb /home/paul/WebstormProjects/mujocoweb
unpack_repo aibot /home/paul/WebstormProjects/AIbot

step "Daten auspacken (3D-Modelle, Szenen, Demos)"
if [[ -f "$PACKAGE/daten/3Dmodels.tar.gz" && ! -d /home/paul/Desktop/3Dmodels ]]; then
    mkdir -p /home/paul/Desktop
    tar -C /home/paul/Desktop -xzf "$PACKAGE/daten/3Dmodels.tar.gz"
fi
mkdir -p /home/paul/.local/share
tar -C /home/paul/.local/share --skip-old-files -xzf "$PACKAGE/daten/local-share.tar.gz" 2>/dev/null || true

# --- 4. Python-Umgebungen ---------------------------------------------------
step "Miniconda"
if [[ ! -x "$CONDA/bin/conda" ]]; then
    curl -fsSL -o /tmp/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-x86_64.sh
    bash /tmp/miniconda.sh -b -p "$CONDA"
    "$CONDA/bin/conda" tos accept --override-channels --channel https://repo.anaconda.com/pkgs/main >/dev/null 2>&1 || true
    "$CONDA/bin/conda" tos accept --override-channels --channel https://repo.anaconda.com/pkgs/r >/dev/null 2>&1 || true
else
    note "Schon installiert."
fi

step "Umgebung für das Web-Backend (dapg38)"
if [[ ! -d "$CONDA/envs/dapg38" ]]; then
    "$CONDA/bin/conda" env create -q -n dapg38 -f "$PACKAGE/umgebungen/dapg38.yml" || {
        warn "Die exakte Umgebung ließ sich nicht herstellen. Ich baue eine schlanke Variante aus requirements.txt."
        "$CONDA/bin/conda" create -y -q -n dapg38 python=3.8
        "$CONDA/envs/dapg38/bin/pip" install -q -r /home/paul/PycharmProjects/dapg/requirements.txt
    }
else
    note "Schon vorhanden."
fi

if [[ "$HAS_GPU" == 1 ]]; then
    step "Isaac Lab (dauert lange: Isaac Sim ist mehrere GB groß)"
    if [[ ! -d "$CONDA/envs/env_isaaclab1" ]]; then
        "$CONDA/bin/conda" create -y -q -n env_isaaclab1 python=3.11
    fi
    if [[ ! -d /home/paul/IsaacLab/.git ]]; then
        git clone -q https://github.com/isaac-sim/IsaacLab.git /home/paul/IsaacLab
        git -C /home/paul/IsaacLab checkout -q "$(cat "$PACKAGE/umgebungen/isaaclab.commit")"
        git -C /home/paul/IsaacLab apply "$PACKAGE/umgebungen/isaaclab-aenderungen.patch" || warn "Die eigenen Isaac-Lab-Änderungen ließen sich nicht anwenden (nicht kritisch)."
    fi
    ISAAC_PIP="$CONDA/envs/env_isaaclab1/bin/pip"
    "$ISAAC_PIP" install -q --extra-index-url https://pypi.nvidia.com -r "$PACKAGE/umgebungen/env_isaaclab1-pip.txt" || {
        warn "Nicht alle Pakete in exakt dieser Version verfügbar; installiere Isaac Sim 5.0 direkt."
        "$ISAAC_PIP" install -q --extra-index-url https://pypi.nvidia.com "isaacsim[all,extscache]==5.0.0"
    }
    (cd /home/paul/IsaacLab && PATH="$CONDA/envs/env_isaaclab1/bin:$PATH" OMNI_KIT_ACCEPT_EULA=YES ./isaaclab.sh --install rsl_rl) || warn "Isaac Lab ließ sich nicht vollständig installieren, siehe Ausgabe oben."
fi

# --- 5. Schlüssel -----------------------------------------------------------
step "API-Schlüssel"
ENV_FILE=/home/paul/PycharmProjects/dapg/.env
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
ask_secret() {  # Name, Erklärung
    if grep -q "^$1=" "$ENV_FILE"; then
        note "$1 ist schon eingetragen."
        return
    fi
    printf '    %s (%s)\n    Wert einfügen, Enter zum Überspringen: ' "$1" "$2"
    local value
    read -rs value
    echo
    [[ -n "$value" ]] && printf '%s=%s\n' "$1" "$value" >> "$ENV_FILE"
}
ask_secret ANTHROPIC_API_KEY "für den Environment Builder, aus console.anthropic.com"
ask_secret OPENAI_API_KEY "optional, für den alten Python-Assistenten"
if ! grep -q '^EDITOR_TOKEN=' "$ENV_FILE"; then
    printf 'EDITOR_TOKEN=%s\n' "$(openssl rand -hex 32)" >> "$ENV_FILE"
    note "Neues Passwort für den Code-Editor erzeugt (steht in $ENV_FILE)."
fi

# --- 6. Tunnel-Programm -----------------------------------------------------
step "Cloudflare-Tunnel-Programm"
BIN=/home/paul/WebstormProjects/mujocoweb/cloudflared-linux-amd64
if [[ ! -x "$BIN" ]]; then
    curl -fsSL -o "$BIN" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
    chmod +x "$BIN"
fi

# --- 7. GitHub-Zugang -------------------------------------------------------
step "GitHub-Zugang (der Tunnel veröffentlicht seine Adresse per git push)"
if ! git -C /home/paul/WebstormProjects/mujocoweb ls-remote -q origin >/dev/null 2>&1 \
   || ! git -C /home/paul/WebstormProjects/mujocoweb push --dry-run -q origin HEAD >/dev/null 2>&1; then
    if ! command -v gh >/dev/null; then sudo apt-get install -y -qq gh >/dev/null; fi
    note "Bitte bei GitHub anmelden (Browser öffnet sich):"
    gh auth login --git-protocol https --web
    gh auth setup-git
fi
git -C /home/paul/WebstormProjects/mujocoweb config user.name >/dev/null || git -C /home/paul/WebstormProjects/mujocoweb config user.name "Paul"
git -C /home/paul/WebstormProjects/mujocoweb config user.email >/dev/null || git -C /home/paul/WebstormProjects/mujocoweb config user.email "paul@users.noreply.github.com"

# --- 8. Dienste -------------------------------------------------------------
step "Dienste einrichten und starten"
mkdir -p /home/paul/.config/systemd/user
cp -rn "$PACKAGE/systemd/"* /home/paul/.config/systemd/user/
systemctl --user daemon-reload
SERVICES=(mujocoweb-backend.service mujocoweb-quick-tunnel.service)
[[ "$HAS_GPU" == 1 ]] && SERVICES+=(mujocoweb-isaac.service)
if [[ "$HAS_GPU" == 0 ]]; then
    mkdir -p /home/paul/.config/systemd/user/mujocoweb-backend.service.d
    printf '[Service]\nEnvironment=MUJOCO_GL=osmesa\n' > /home/paul/.config/systemd/user/mujocoweb-backend.service.d/cpu.conf
    systemctl --user daemon-reload
fi
systemctl --user enable --now "${SERVICES[@]}"
note "Damit die Dienste auch ohne Anmeldung nach einem Neustart laufen:"
sudo loginctl enable-linger "$USER" || warn "Lingering ließ sich nicht einschalten; dann nach jedem Neustart einmal anmelden."

step "Fertig"
note "In etwa einer Minute veröffentlicht der Tunnel seine neue Adresse auf GitHub,"
note "Vercel baut die Website neu, und https://mujocoweb.vercel.app nutzt diesen Rechner."
note "Status:  systemctl --user status ${SERVICES[*]}"
note "Wichtig: Läuft der alte Rechner wieder, dort die Dienste stoppen, sonst wechseln"
note "sich beide Rechner mit der Tunnel-Adresse ab:  systemctl --user stop mujocoweb-quick-tunnel"
