#!/bin/bash
# Presentation: the right panel follows the user's last action.
#  - After an action in the editor (clicking a slide object), the editor's
#    settings panel shows, even with the assistant open.
#  - After an action in the assistant (send, Keep, Undo), the assistant stays.
# Needs a running session (tools/e2e/eo start). Exits non-zero on the first failure.
set -uo pipefail
cd "$(dirname "$0")/.."
GUID='asc.{07354CA4-28FF-44B2-AC70-8E040074A0DE}'
fail=0

pane() {
  ./eo state | python3 -c "import json,sys; r=json.load(sys.stdin)['editor']['rightMenu']; print(r['pane'] or r['pluginPane'] or 'collapsed')"
}
expect() {  # expect <step> <shape|assistant>
  local want got
  want=$([ "$2" = shape ] && echo id-shape-settings || echo panel-plugins-ai-assistant)
  got=$(pane)
  if [ "$got" = "$want" ]; then echo "ok   $1 -> $got"; else echo "FAIL $1 -> $got (expected $want)"; fail=1; fi
}
until_shape_selectable() {
  for _ in $(seq 1 20); do
    [ "$(./eo eval editor 'return !PE.getController("RightMenu").rightmenu.btnShape.isDisabled()')" = true ] && return 0
    ./eo mouse editor "$1" "$2" >/dev/null; ./eo wait 300 >/dev/null
  done
  echo "FAIL could not select the title box"; exit 1
}
btn_id() { ./eo eval editor "return PE.getController('RightMenu').rightmenu.$1.cmpEl.attr('id')" | tr -d '"'; }

./eo open slide >/dev/null
until_shape_selectable 870 415
./eo type "Hello box" >/dev/null
# Open shape settings with its button; the editor then prefers that panel.
# (The editor remembers a collapsed right menu between runs, so a click may close it: click again.)
for _ in 1 2; do
  [ "$(pane)" = id-shape-settings ] && [ "$(./eo eval editor 'return PE.getController("RightMenu")._priorityArr.indexOf(4) >= 0')" = true ] && break
  ./eo click editor "#$(btn_id btnShape)" >/dev/null; ./eo wait 500 >/dev/null
done
expect "1. shape settings opened by its button" shape
echo "     plugin: $(./eo plugin start | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')"
expect "2. assistant started" assistant
./eo mouse editor 700 415 >/dev/null; ./eo wait 1500 >/dev/null
expect "3. clicked the title on the slide" shape
AI="#$(./eo eval editor "return PE.getController('RightMenu').rightmenu.getPluginButton('$GUID')[0].cmpEl.attr('id')" | tr -d '"')"
show_assistant() { [ "$(pane)" = panel-plugins-ai-assistant ] || { ./eo click editor "$AI" >/dev/null; ./eo wait 500 >/dev/null; }; }
show_assistant
expect "4. assistant button in the right toolbar" assistant
./eo send "Make the title text dark red" >/dev/null
expect "5. after Send" assistant
./eo click plugin 'button:has-text("Keep")' >/dev/null 2>&1; ./eo wait 1500 >/dev/null
expect "6. after Keep" assistant
./eo mouse editor 700 415 >/dev/null; ./eo wait 1500 >/dev/null
expect "7. clicked the title on the slide" shape
show_assistant
./eo send "Make the subtitle text blue" >/dev/null
expect "8. back in the assistant, another Send" assistant
./eo click plugin 'button:has-text("Undo")' >/dev/null 2>&1; ./eo wait 1500 >/dev/null
expect "9. after Undo" assistant
exit $fail
