// 촬영 로케이션 맵 — 실시간 차량 소요 시간 중계 (Cloudflare Worker)
//
// 하는 일: 지도 페이지가 보낸 출발·도착 좌표로 네이버 Directions 5 API(실시간 교통 반영)를 대신 호출하고
//          { minutes, meters } 만 돌려준다. 네이버 비밀 키는 이 Worker의 환경 변수에만 있고 페이지에는 없다.
//
// 필요한 환경 변수 (Cloudflare → Workers → 이 Worker → Settings → Variables and Secrets):
//   NCP_KEY_ID  네이버 클라우드 Maps Application의 Client ID   (Text)
//   NCP_KEY     같은 Application의 Client Secret               (Secret — 반드시 '암호화' 유형으로)
//   ALLOWED_ORIGINS (선택) 호출을 허용할 사이트, 쉼표로 구분. 기본값 https://space-wm.github.io
//
// 호출 형식: GET /?start=경도,위도&goal=경도,위도   →  {"minutes":14,"meters":5230,"at":"…"}

const ENDPOINTS = [
  'https://maps.apigw.ntruss.com/map-direction/v1/driving',        // 현재 주소
  'https://naveropenapi.apigw.ntruss.com/map-direction/v1/driving' // 예전 주소 (예전에 만든 키용)
];
const CACHE_SECONDS = 180; // 같은 구간은 3분 동안 다시 묻지 않는다 (요금·호출 수 절약)

export default {
  async fetch(req, env, ctx) {
    const allowed = (env.ALLOWED_ORIGINS || 'https://space-wm.github.io').split(',').map(s => s.trim()).filter(Boolean);
    const origin = req.headers.get('Origin') || '';
    const ok = allowed.includes(origin);
    const cors = { 'Access-Control-Allow-Origin': ok ? origin : allowed[0], 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json({ error: 'GET only' }, 405, cors);
    if (!ok) return json({ error: 'origin not allowed' }, 403, cors);
    if (!env.NCP_KEY_ID || !env.NCP_KEY) return json({ error: 'NCP_KEY_ID / NCP_KEY 환경 변수가 없습니다' }, 500, cors);

    const u = new URL(req.url);
    const pt = s => /^-?\d{1,3}(\.\d+)?,-?\d{1,2}(\.\d+)?$/.test(s || '') ? s.split(',').map(v => (+v).toFixed(4)).join(',') : null;
    const start = pt(u.searchParams.get('start')), goal = pt(u.searchParams.get('goal'));
    if (!start || !goal) return json({ error: 'start, goal 은 "경도,위도" 형식이어야 합니다' }, 400, cors);

    const cacheKey = new Request(`https://route-cache.local/?start=${start}&goal=${goal}`);
    const cached = await caches.default.match(cacheKey);
    if (cached) return withHeaders(cached, cors);

    let lastErr = 'naver error';
    for (const ep of ENDPOINTS) {
      const res = await fetch(`${ep}?start=${start}&goal=${goal}&option=trafast`, {
        headers: { 'x-ncp-apigw-api-key-id': env.NCP_KEY_ID, 'x-ncp-apigw-api-key': env.NCP_KEY }
      });
      const data = await res.json().catch(() => ({}));
      const sum = data && data.route && data.route.trafast && data.route.trafast[0] && data.route.trafast[0].summary;
      if (sum) {
        const out = json({ minutes: Math.max(1, Math.round(sum.duration / 60000)), meters: sum.distance, at: new Date().toISOString() },
          200, { ...cors, 'Cache-Control': `max-age=${CACHE_SECONDS}` });
        ctx.waitUntil(caches.default.put(cacheKey, out.clone()));
        return out;
      }
      lastErr = (data.error && (data.error.message || data.error.errorCode)) || data.message || `HTTP ${res.status}`;
      if (res.status !== 401 && res.status !== 404) break; // 인증·주소 문제일 때만 예전 주소로 다시 시도
    }
    return json({ error: lastErr }, 502, cors);
  }
};

const json = (o, status, headers) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
function withHeaders(res, headers) { const r = new Response(res.body, res); Object.entries(headers).forEach(([k, v]) => r.headers.set(k, v)); return r; }
