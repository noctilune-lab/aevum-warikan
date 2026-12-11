#!/usr/bin/env bash
# Warikan ローカルデモ環境の起動・停止・状態確認
#
# 使い方:
#   ./start-demo.sh          起動（チェーン初期化 → デプロイ＋シード → Webビルド → Web起動）
#   ./start-demo.sh stop     停止（HardhatノードとWebサーバを止める）
#   ./start-demo.sh status   状態確認のみ
#
# 注意: 起動のたびにローカルチェーンは初期状態に戻ります（セッションはシード3件のみ）。
# VM再起動後もこのスクリプト1本で撮影可能な状態まで復旧できます。
set -euo pipefail

cd "$(dirname "$0")"
export PATH="$HOME/.local/share/pnpm/bin:$PATH"

NODE_LOG=/tmp/warikan-node.log
WEB_LOG=/tmp/warikan-web.log
RPC=http://127.0.0.1:8545
WEB=http://127.0.0.1:3000

stop_all() {
  # ポート 8545 / 3000 を掴んでいるプロセスを止める
  for port in 8545 3000; do
    if command -v fuser >/dev/null 2>&1; then
      fuser -k "${port}/tcp" >/dev/null 2>&1 || true
    fi
  done
  pkill -f "hardhat node" >/dev/null 2>&1 || true
  pkill -f "next start" >/dev/null 2>&1 || true
  pkill -f "next-server" >/dev/null 2>&1 || true
  sleep 2
}

wait_rpc() {
  for _ in $(seq 1 60); do
    if curl -s -X POST "$RPC" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null | grep -q '0x7a69'; then
      return 0
    fi
    sleep 1
  done
  echo "ERROR: Hardhatノードが起動しませんでした。ログ: $NODE_LOG" >&2
  tail -n 20 "$NODE_LOG" >&2 || true
  return 1
}

wait_web() {
  for _ in $(seq 1 90); do
    if curl -s "$WEB/api/relay?chainId=31337" 2>/dev/null | grep -q '"enabled":true'; then
      return 0
    fi
    sleep 1
  done
  echo "ERROR: Webサーバ（リレー有効化）が確認できませんでした。ログ: $WEB_LOG" >&2
  tail -n 20 "$WEB_LOG" >&2 || true
  return 1
}

show_status() {
  echo "--- 状態 ---"
  if curl -s -X POST "$RPC" -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' 2>/dev/null | grep -q '0x7a69'; then
    echo "チェーン: 起動中 (chain 31337, $RPC)"
  else
    echo "チェーン: 停止中"
  fi
  if curl -s "$WEB/api/relay?chainId=31337" 2>/dev/null | grep -q '"enabled":true'; then
    echo "Web:     起動中 ($WEB, リレー有効)"
  else
    echo "Web:     停止中またはリレー無効"
  fi
  if [ -f deployments/local.json ]; then
    echo "デプロイ記録: deployments/local.json"
    grep -E '"warikan"|"token"|"collecting"|"funded"|"refunding"' deployments/local.json || true
  fi
}

case "${1:-start}" in
  stop)
    stop_all
    echo "停止しました。"
    show_status
    exit 0
    ;;
  status)
    show_status
    exit 0
    ;;
  start)
    ;;
  *)
    echo "使い方: $0 [start|stop|status]" >&2
    exit 1
    ;;
esac

echo "=== Warikan ローカルデモ起動 ==="
stop_all

echo "[1/4] Hardhatノード起動..."
nohup pnpm node:local >"$NODE_LOG" 2>&1 &
wait_rpc
echo "      OK (chain 31337)"

echo "[2/4] デプロイ＋シード（MockUSD8 / Warikan / セッション3件）..."
pnpm deploy:local 2>&1 | grep -E "MockUSD8:|Warikan:|Seeded|Saved|Wrote" || true

echo "[3/4] Webビルド..."
pnpm build:web >/tmp/warikan-build.log 2>&1 || { echo "ERROR: ビルド失敗。/tmp/warikan-build.log を確認" >&2; tail -n 30 /tmp/warikan-build.log >&2; exit 1; }
echo "      OK"

echo "[4/4] Web起動..."
nohup pnpm --filter web start >"$WEB_LOG" 2>&1 &
wait_web
echo "      OK (リレー有効)"

echo
echo "=== 撮影可能状態になりました ==="
echo "  ホーム:        $WEB/"
echo "  セットアップ:  $WEB/setup   （7/7 グリーンを確認）"
echo "  セッション0:   $WEB/s/0  collecting（20.00/30.00, 2/3支払い済み）"
echo "  セッション1:   $WEB/s/1  funded（20.00/20.00, Withdraw可能）"
echo "  セッション2:   $WEB/s/2  refunding（20.00/30.00, 期限切れ・キー付与済み）"
echo "  ドキュメント:  $WEB/docs"
echo
echo "  アカウント（Hardhat公開テストアカウント）:"
echo "    organizer 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 (#0)"
echo "    payer1    0x70997970C51812dc3A010C7d01b50e0d17dc79C8 (#1)"
echo "    payer2    0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC (#2)"
echo "    payer3    0x90F79bf6EB2c4f870365E785982E1f101E93b906 (#3, mock wallet自動接続)"
echo "    relayer   0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65 (#4)"
echo "    agent     0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc (#5)"
echo "  秘密鍵は hardhat node 起動ログ（$NODE_LOG）に表示される公開テスト鍵です。"
echo
echo "  ※ セッション2が Refunding 表示になるのは起動から約2分後（UIはブラウザ時計基準）。"
echo "  ※ 検証を回す場合: pnpm e2e:local（撮影用チェーンにE2Eセッションが増えるので撮影前は避ける）"
echo "  停止: ./start-demo.sh stop"
