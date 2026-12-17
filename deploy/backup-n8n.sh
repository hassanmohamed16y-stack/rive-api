#!/usr/bin/env bash
# نسخة احتياطية يومية من n8n على السيرفر: كل الـ workflows (JSON) + لقطة من قاعدة بيانات n8n (فيها جداول rive_*).
# بتتشغّل من cron على السيرفر. ماتحتاجش أي مفتاح. بتحتفظ بآخر KEEP_DAYS يوم.
# لو لقت شكل Token أو مفتاح سري جوه أي workflow بتعمل خطأ (exit 2) وتسيب الملف مع علامة SECRET.
set -euo pipefail
CONTAINER="${N8N_CONTAINER:-rive-n8n-1}"
DIR="${BACKUP_DIR:-/opt/rive/backups/n8n}"
KEEP_DAYS="${KEEP_DAYS:-14}"
TS="$(date +%F_%H%M)"
WORK="$(mktemp -d)"
DETAIL=""
# يبلّغ n8n (P4-08) بنتيجة النسخة: OK أو FAILED. موقّع بنفس سر الباك إند. السر مابقاش في بيئة الـ container (N8N_BLOCK_ENV_ACCESS_IN_NODE=true):
# بيتقرا من deploy/.env على السيرفر وبيتبعت للأمر ده بس (docker exec -e)، ومش بيتكتب في أي ملف.
# لو التبليغ فشل مابنعملش حاجة: النسخة نفسها أهم.
report() {
  local ENVF; ENVF="$(dirname "${BASH_SOURCE[0]}")/.env"
  local SEC=""
  [ -f "$ENVF" ] && SEC="$(grep -m1 '^RIVE_AGENT_WEBHOOK_SECRET=' "$ENVF" | cut -d= -f2- || true)"
  docker exec -e S="$1" -e D="$2" -e RIVE_AGENT_WEBHOOK_SECRET="$SEC" "$CONTAINER" node -e "const c=require('crypto'),h=require('http');const b=JSON.stringify({name:'n8n',status:process.env.S,detail:process.env.D});const t=String(Math.floor(Date.now()/1000));const s='v1='+c.createHmac('sha256',process.env.RIVE_AGENT_WEBHOOK_SECRET||'').update(t+'.'+b).digest('hex');const r=h.request({host:'localhost',port:5678,path:'/webhook/rive-backup',method:'POST',headers:{'content-type':'application/json','x-rive-timestamp':t,'x-rive-signature':s}},x=>x.resume());r.on('error',()=>{});r.end(b)" >/dev/null 2>&1 || true
}
finish() {
  rc=$?
  rm -rf "$WORK"
  if [ "$rc" -eq 0 ]; then report OK "$DETAIL"; else report FAILED "${DETAIL:-exit $rc}"; fi
}
trap finish EXIT
mkdir -p "$DIR"

docker exec "$CONTAINER" sh -c 'rm -rf /tmp/bk && mkdir -p /tmp/bk/wf && n8n export:workflow --all --separate --output=/tmp/bk/wf/' >/dev/null
docker cp "$CONTAINER":/tmp/bk/wf "$WORK/wf"
COUNT="$(find "$WORK/wf" -name '*.json' | wc -l)"
if [ "$COUNT" -lt 1 ]; then echo "ERROR: no workflows exported" >&2; exit 1; fi

# لقطة متسقة من قاعدة البيانات (VACUUM INTO). لو فشلت بنكمل بنسخة الـ workflows بس ونعرض تحذير.
if docker exec "$CONTAINER" node -e "
const base='/usr/local/lib/node_modules/n8n';
const sqlite3=require(require.resolve('sqlite3',{paths:[base]}));
const db=new sqlite3.Database('/home/node/.n8n/database.sqlite');
db.run(\"VACUUM INTO '/tmp/bk/n8n.sqlite'\",e=>{if(e){console.error(e.message);process.exit(1)}db.close();});
" 2>/dev/null; then
  docker cp "$CONTAINER":/tmp/bk/n8n.sqlite "$WORK/n8n.sqlite"
  gzip -f "$WORK/n8n.sqlite"
else
  echo "WARN: database snapshot skipped" >&2
fi
docker exec "$CONTAINER" rm -rf /tmp/bk

SECRET=0
if grep -rEl '[0-9]{8,10}:[A-Za-z0-9_-]{35}|Bearer [A-Za-z0-9._-]{30,}|sk-[A-Za-z0-9]{20,}|EAA[A-Za-z0-9]{40,}' "$WORK/wf" >"$WORK/secret_files.txt" 2>/dev/null; then SECRET=1; fi

OUT="$DIR/n8n_$TS.tgz"
tar -czf "$OUT" -C "$WORK" .
chmod 600 "$OUT"
find "$DIR" -name 'n8n_*.tgz' -mtime +"$KEEP_DAYS" -delete
DETAIL="$COUNT workflows, $(du -h "$OUT" | cut -f1)"
echo "OK $OUT ($DETAIL)"
if [ "$SECRET" -eq 1 ]; then DETAIL="possible secret inside a workflow"; echo "ERROR: possible secret inside a workflow, see secret_files.txt in the archive" >&2; exit 2; fi
