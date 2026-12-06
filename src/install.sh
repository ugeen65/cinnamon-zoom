#!/bin/bash
# Installa Cinnamon-zoom per l'utente corrente:
#  - l'estensione "Cinnamon-zoom (pannello)": effetti sulle icone già presenti nel pannello
#  - l'applet "Cinnamon-zoom": un dock in stile Plank (facoltativo)
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"

EXT="cinnamon-zoom-panel@ugeen65"
mkdir -p "$HOME/.local/share/cinnamon/extensions"
rm -rf "$HOME/.local/share/cinnamon/extensions/$EXT"
cp -r "$DIR/$EXT" "$HOME/.local/share/cinnamon/extensions/"
echo "Estensione installata."

APPLET="cinnamon-zoom@ugeen65"
mkdir -p "$HOME/.local/share/cinnamon/applets"
rm -rf "$HOME/.local/share/cinnamon/applets/$APPLET"
cp -r "$DIR/$APPLET" "$HOME/.local/share/cinnamon/applets/"
echo "Applet installato."

echo
echo "Ora apri Impostazioni di sistema > Estensioni, seleziona 'Cinnamon-zoom (pannello)' e premi +."
echo "Se l'avevi già attivata, riavvia Cinnamon con Ctrl+Alt+Esc."
