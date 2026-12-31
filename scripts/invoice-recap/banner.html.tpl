<!-- Monthly invoice recap banner. Filled by recap.cjs; only the double-brace keys change.
     Flat jersey yellow, one ink, one font family. No cards, no gradients, no pills. -->
<!doctype html>
<html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..900&display=block" rel="stylesheet">
<style>
  :root{--sun:#ffdc2e;--ink:#17130a}
  *{box-sizing:border-box;margin:0;padding:0}
  body{width:1600px;height:900px;overflow:hidden;background:var(--sun);color:var(--ink);
    font-family:'Archivo',sans-serif;font-variant-numeric:tabular-nums lining-nums}
  #stage{position:relative;width:1600px;height:900px;overflow:hidden}
  .siggy{position:absolute;left:965px;top:36px;height:1130px}
  .left{position:absolute;left:64px;top:52px;width:960px}
  h1{font-size:54px;line-height:1;font-weight:800;letter-spacing:-.015em}
  .total{margin:20px 0 0 -6px;font-size:206px;line-height:.86;font-weight:900;font-stretch:62%;letter-spacing:-.025em;white-space:nowrap}
  .sum{margin-top:28px;font-size:34px;line-height:1.32;font-weight:600;max-width:840px}
  .lists{position:absolute;left:64px;bottom:52px;width:888px;display:grid;grid-template-columns:400px 440px;column-gap:48px}
  h2{font-size:34px;font-weight:800;padding-bottom:12px;border-bottom:6px solid var(--ink);margin-bottom:12px}
  .row{display:flex;justify-content:space-between;align-items:baseline;font-size:38px;line-height:1.5;font-weight:600;white-space:nowrap}
  .row:first-of-type{font-size:50px;line-height:1.35;font-weight:900;font-stretch:80%}
  .row span{overflow:hidden;text-overflow:ellipsis;padding-right:16px}
</style></head><body>
<div id="stage">
  <img class="siggy" src="siggy.png">
  <div class="left">
    <h1>Patungan {{MONTH}} {{YEAR}}</h1>
    <div class="total">{{TOTAL}}</div>
    <p class="sum">{{SUMMARY}}</p>
  </div>
  <div class="lists">
    <div><h2>Masih ngutang</h2>
        {{DEBTOR_ROWS}}
    </div>
    <div><h2>Paling banyak nalangin</h2>
        {{FRONTER_ROWS}}
    </div>
  </div>
</div>
<script>
  // Long names and bigger totals shrink to fit instead of being cut off.
  document.fonts.ready.then(() => {
    const shrink = (el, fits) => {
      let size = parseFloat(getComputedStyle(el).fontSize);
      while (!fits() && size > 20) el.style.fontSize = `${(size -= 1)}px`;
    };
    const total = document.querySelector('.total');
    total.style.width = 'max-content';
    shrink(total, () => total.offsetWidth <= 870);
    for (const row of document.querySelectorAll('.row')) {
      const name = row.querySelector('span');
      shrink(row, () => name.scrollWidth <= name.clientWidth);
    }
  });
</script>
</body></html>
