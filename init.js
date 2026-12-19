
// ======================================================================= start
(function () {
  const q = new URLSearchParams(location.hash.slice(1));
  const m = q.get('mode'); if (m === 'tag' || m === 'extreme') mode = m;
  const mp = q.get('map'); let mi = MAPS.findIndex((x) => x.id === mp); if (mi < 0) mi = parseInt(mp);
  if (mi >= 0 && mi < MAPS.length) { mapIdx = mi; $('selMap').value = String(mi); }
  const xt = q.get('x'); if (xt === 'tag' || xt === 'infection') $('selXType').value = xt;
  const xn = q.get('n'); if (xn && [...$('selXCount').options].some((o) => o.value === xn)) $('selXCount').value = xn;
  if (mode === 'extreme') ensureBigMap();
})();
resize();
startTraining(false);
requestAnimationFrame(frame);
(function () {
  const q = new URLSearchParams(location.hash.slice(1)), aj = q.get('join');
  if (aj) { const [nm, gm] = aj.split(':'); $('inName').value = nm; doJoin(gm === 'tag' ? 'tag' : 'notag'); }
  else if (MAPS[mapIdx].online) showJoin();
})();
