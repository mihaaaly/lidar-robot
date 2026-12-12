#!/usr/bin/env bash
# Run as admin after backup, with motor power OFF or all wheels securely raised.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=/home/admin/lidar-robot/lidar-robot
units=/etc/systemd/system
[[ $(hostname -s) == pi5-ros && $(id -un) == admin && $PWD != "$dest" ]]
[[ ${1:-} == --motor-power-off || ${1:-} == --wheels-secured ]] || {
    echo 'Kapcsold le a motortápot, vagy stabilan bakold fel a robotot!'; exit 1;
}
for file in robot/supervised_drive.py robot/manual_control.py robot/src/motor_controller.py robot/preview/map_save.py robot/preview/localization.py robot/preview/fastdds-loopback.xml server/server.js web/public/workspace.html deploy/systemd/lidar-auth.service.d/workspace.conf; do
    test -s "$file"
done
for file in config/{ekf,mapper_params_online_async,nav2_params}.yaml src/mpu6050_node.py data/{robot,auth}.db; do
    test -s "$dest/robot/$file"
done
sqlite3 -readonly "$dest/robot/data/robot.db" 'SELECT map_name, map_file, home_x, home_y, home_theta, is_active FROM maps LIMIT 0;'
systemd-analyze verify deploy/systemd/lidar-*.service
/usr/bin/python3 -c 'import numpy'
sudo -v
sudo systemctl disable --now robot-bringup.service lidar-robot.service webui.service
sudo systemctl stop lidar-auth.service lidar-workspace-preview.service
sudo systemctl stop lidar-manual-control.service lidar-motor-controller.service 2>/dev/null || {
    if systemctl is-active --quiet lidar-manual-control.service lidar-motor-controller.service; then exit 1; fi
}
rsync -aR --exclude=__pycache__ --exclude=node_modules --exclude=server/data server web/public web/experimental robot/supervised_drive.py robot/manual_control.py robot/src/motor_controller.py robot/preview deploy/systemd "$dest/"
if systemctl cat lidar-manual-control.service >/dev/null 2>&1; then
    sudo systemctl disable lidar-manual-control.service
fi
sudo install -m 0644 deploy/systemd/lidar-{auth,workspace-preview,motor-controller}.service "$units/"
sudo install -D -m 0644 deploy/systemd/lidar-auth.service.d/workspace.conf "$units/lidar-auth.service.d/workspace.conf"
sudo systemctl daemon-reload
sudo systemctl enable --now nodered.service lidar-auth.service
for service in nodered lidar-auth lidar-workspace-preview lidar-motor-controller; do
    systemctl is-active --quiet "$service"
done
curl -fsS --max-time 4 --retry 5 --retry-connrefused http://127.0.0.1:8080/auth.html -o /dev/null
curl -fsS --max-time 4 --retry 5 --retry-connrefused http://127.0.0.1:19190/telemetry -o /dev/null
cd "$dest/server"
node <<'JS'
const { requestControl } = require('./lib/manual-control');
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
        const result = await requestControl('/run/lidar-manual-control/control.sock', { action: 'status' });
        if (result.value?.ready) return;
        await delay(1000);
    }
    throw new Error('Manual Control nem üzemkész. Ellenőrizd a lidar-motor-controller és lidar-workspace-preview naplóját.');
})();
JS
echo 'Workspace: http://pi5-ros.local:8080/'
