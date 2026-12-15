import { createServer } from 'node:http';
import { config } from './src/config.js';
import { error, requestLog, securityHeaders, serveStatic } from './src/http.js';
import { db } from './src/db.js';
import './src/node-database.js';
import { handleApiRequest } from './src/api.js';

const server = createServer(async (req, res) => {
  const started = Date.now();
  securityHeaders(res);

  let url;
  try {
    url = new URL(req.url, config.appUrl);
  } catch {
    return error(res, 400, 'bad_request', 'URL invalide.');
  }
  if (url.pathname.startsWith('/api/')) return handleApiRequest(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return error(res, 405, 'method_not_allowed', 'Méthode non autorisée.');
  }
  if (!serveStatic(req, res, url.pathname)) error(res, 404, 'not_found', 'Page introuvable.');
  requestLog(req, res, started);
});

server.listen(config.port, config.host, () => {
  console.log('');
  console.log('  POUSSE. ENCORE. — serveur démarré');
  console.log(`  http://localhost:${config.port}`);
  console.log(`  base de données : ${config.dbFile}`);
  console.log(
    `  paiement : ${config.stripe.configured ? 'Stripe' : ''}${config.stripe.configured && config.paypal.configured ? ' + ' : ''}${config.paypal.configured ? `PayPal (${config.paypal.mode})` : ''}${!config.stripe.configured && !config.paypal.configured ? (config.allowSandboxBilling ? 'caisse d’essai (test)' : 'non configuré') : ''}`
  );
  console.log('');
});

function shutdown(signal) {
  console.log(`\n${signal} reçu, arrêt du serveur…`);
  server.close(() => {
    try {
      db.close();
    } catch (err) {
      console.error('[shutdown] Database close failed.', err);
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server };
