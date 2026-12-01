<!-- Monthly invoice recap banner. Filled by recap.cjs; only the double-brace keys change. -->
<!doctype html>
<html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;700;800;900&family=JetBrains+Mono:wght@600;700&display=block" rel="stylesheet">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{width:1600px;height:900px;overflow:hidden;background:#08080b;font-family:'Inter',sans-serif;color:#f4f1ea}
  #stage{position:relative;width:1600px;height:900px;overflow:hidden;
    background:
      radial-gradient(900px 600px at 82% 30%, rgba(255,196,0,.16), transparent 60%),
      radial-gradient(700px 500px at 10% 100%, rgba(139,92,246,.18), transparent 60%),
      #08080b}
  .grain{position:absolute;inset:0;opacity:.06;background-image:repeating-linear-gradient(0deg,#fff 0 1px,transparent 1px 3px)}
  .left{position:absolute;left:72px;top:70px;width:820px;z-index:3}
  .kicker{font-size:20px;font-weight:800;letter-spacing:.28em;color:#ffc800;text-transform:uppercase}
  h1{margin-top:14px;font-size:88px;line-height:.95;font-weight:900;letter-spacing:-.02em}
  h1 span{color:#ffc800}
  .big{margin-top:34px;display:flex;align-items:flex-end;gap:22px}
  .big .num{font-family:'JetBrains Mono',monospace;font-size:76px;font-weight:700;letter-spacing:-.02em}
  .badge{margin-bottom:14px;padding:8px 14px;border-radius:999px;font-weight:800;font-size:22px}
  .badge.up{background:rgba(255,80,80,.14);color:#ff7a7a;border:1px solid rgba(255,80,80,.35)}
  .badge.down{background:rgba(94,224,160,.14);color:#5ee0a0;border:1px solid rgba(94,224,160,.35)}
  .sub{margin-top:8px;font-size:22px;color:#a9a3b5}
  .tiles{margin-top:30px;display:flex;gap:14px}
  .tile{flex:1;padding:16px 18px;border-radius:18px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08)}
  .tile b{display:block;font-family:'JetBrains Mono',monospace;font-size:30px}
  .tile span{font-size:15px;color:#a9a3b5;text-transform:uppercase;letter-spacing:.12em;font-weight:700}
  .amber{color:#ffc800}.red{color:#ff7a7a}.green{color:#5ee0a0}
  .lists{margin-top:26px;display:flex;gap:16px}
  .list{flex:1;padding:16px 18px;border-radius:18px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.07)}
  .list h3{font-size:15px;letter-spacing:.14em;text-transform:uppercase;color:#a9a3b5;margin-bottom:8px}
  .row{display:flex;justify-content:space-between;font-size:19px;padding:3px 0}
  .row i{font-style:normal;color:#6f6880;width:24px;display:inline-block}
  .row em{font-style:normal;font-family:'JetBrains Mono',monospace;font-weight:700}
  .shot{position:absolute;left:712px;bottom:54px;width:520px;z-index:1;border-radius:18px;overflow:hidden;
    border:1px solid rgba(255,255,255,.14);box-shadow:0 30px 80px rgba(0,0,0,.7);transform:rotate(-3deg)}
  .shot img{display:block;width:100%}
  .siggy{position:absolute;right:-60px;top:40px;height:1000px;z-index:2}
  .bubble{position:absolute;left:880px;top:205px;z-index:3;max-width:230px;padding:14px 18px;border-radius:20px 20px 4px 20px;
    background:#f4f1ea;color:#16131c;font-weight:700;font-size:20px;line-height:1.3;box-shadow:0 12px 30px rgba(0,0,0,.45)}
  .foot{position:absolute;left:72px;bottom:30px;font-size:15px;color:#6f6880;letter-spacing:.06em}
</style></head><body>
<div id="stage">
  <div class="grain"></div>
  <div class="left">
    <div class="kicker">Siggy Ledger · Recap</div>
    <h1>Invoice <span>{{MONTH}}</span> {{YEAR}}</h1>
    <div class="big"><div class="num">{{TOTAL}}</div>{{BADGE}}</div>
    <div class="sub">{{SUBLINE}}</div>
    <div class="tiles">
      <div class="tile"><span>Invoice</span><b>{{COUNT}}</b></div>
      <div class="tile"><span>Lunas</span><b class="green">{{PAID_PCT}}</b></div>
      <div class="tile"><span>Belum balik</span><b class="amber">{{OPEN_SHORT}}</b></div>
    </div>
    <div class="lists">
      <div class="list"><h3>💸 Top ngutang</h3>
        {{DEBTOR_ROWS}}
      </div>
      <div class="list"><h3>🏦 Top nalangin</h3>
        {{FRONTER_ROWS}}
      </div>
    </div>
  </div>
  <img class="siggy" src="siggy.png">
  <div class="bubble">{{BUBBLE}}</div>
  <div class="foot">invoice.decka.my.id · data per {{AS_OF}}</div>
</div>
</body></html>
