import https from 'node:https';

// This endpoint reads one published report. It never receives a workspace ticket.
export default function scorecard(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.writeHead(405).end();
  }
  const origin = process.env.TRIO_ORIGIN;
  const unavailable = () => {
    if (!res.writableEnded) res.writeHead(503).end('{"error":"Scorecard unavailable"}');
  };
  if (!origin || !process.env.TRIO_ORIGIN_CLIENT_CERT || !process.env.TRIO_ORIGIN_CLIENT_KEY) return unavailable();
  const target = new URL('/trio/public-scorecard', origin);
  if (target.protocol !== 'https:' || target.username || target.password) return unavailable();
  const request = https.get(target, {
    ca: process.env.TRIO_ORIGIN_CA,
    cert: process.env.TRIO_ORIGIN_CLIENT_CERT,
    key: process.env.TRIO_ORIGIN_CLIENT_KEY,
    timeout: 8000,
  }, response => {
    if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
      response.resume();
      return unavailable();
    }
    let report = '';
    response.setEncoding('utf8');
    response.on('data', part => {
      report += part;
      if (report.length > 1024 * 1024) response.destroy(Error('Oversize scorecard'));
    });
    response.on('error', unavailable);
    response.on('end', () => res.writeHead(200).end(req.method === 'HEAD' ? undefined : report));
  });
  request.on('timeout', () => request.destroy(Error('Scorecard timeout')));
  request.on('error', unavailable);
}
