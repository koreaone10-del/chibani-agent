#!/data/data/com.termux/files/usr/bin/bash
set -e

echo "=== تجهيز عقدة Chibani agent (C/A) على Termux ==="
pkg update -y
pkg install -y python git openssh

mkdir -p "$HOME/chibani-agent-sandbox"
echo "تم تجهيز الصندوق المعزول لـ C/A في: $HOME/chibani-agent-sandbox"
echo "لتشغيل العقدة الآن:"
echo "export SWARM_HUB_URL=https://chibani-agent-hub.YOUR-SUBDOMAIN.workers.dev"
echo "python3 node-worker/swarm_node.py"
