require('dotenv').config()

const
    express = require('express'),
    app = express(),
    cors = require('cors'),
    body_parser = require('body-parser'),
    routes= require('./api')

app.disable('x-powered-by')

const PRODUCTION = process.env.NODE_ENV === 'production'

// Settings a live server can't run safely without
if( PRODUCTION ) {
    const missing = ['DB_HOST', 'DB_USER', 'DB_NAME', 'APP_URL', 'APP_SECRET', 'CORS_ORIGIN'].filter(name => !(process.env[name] || '').trim())
    if( missing.length ) {
        console.error(`Missing required settings in .env: ${missing.join(', ')}`)
        process.exit(1)
    }
    if( (process.env.APP_SECRET || '').length < 32 ) {
        console.error('APP_SECRET must be at least 32 characters')
        process.exit(1)
    }
}

// Basic hardening for a JSON API
app.use((req, res, next) => {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'cross-origin',
    })
    if( PRODUCTION ) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
    next()
})

if( process.env.TRUST_PROXY )
    app.set('trust proxy', isNaN(process.env.TRUST_PROXY) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY))

app.use( body_parser.urlencoded({ extended: true }) )
// Spreadsheet imports and product photos arrive as base64 JSON, so only those routes get a larger body limit
const jsonSmall = body_parser.json(), jsonMedium = body_parser.json({ limit: '2mb' }), jsonLarge = body_parser.json({ limit: '6mb' })
const largeBody = (path) => path === '/products/import' || /^\/product\/[^/]+\/image$/.test(path)
// Logos, payment QR codes and the payment screenshot a customer may attach to an order
const mediumBody = (path) => path === '/shop/logo' || /^\/shop\/qr-codes(\/[^/]+)?$/.test(path) || /^\/public\/shops\/[^/]+\/orders$/.test(path)
app.use( (req, res, next) => (largeBody(req.path) ? jsonLarge : mediumBody(req.path) ? jsonMedium : jsonSmall)(req, res, next) )
// CORS_ORIGIN: comma-separated web app addresses allowed to call the API (e.g. https://pos.example.com).
// Unset (development) allows any origin. Requests without an Origin (PayMongo webhooks, curl) aren't affected.
const allowedOrigins = (process.env.CORS_ORIGIN || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean)
app.use( cors(allowedOrigins.length ? {
    origin: (origin, callback) => callback(null, !origin || allowedOrigins.includes(origin)),
    exposedHeaders: ['Content-Disposition'],
    maxAge: 600,
} : { exposedHeaders: ['Content-Disposition'] }) )

// For uptime monitors and the deploy script: is the API up and can it reach the database?
const {query} = require('./core/db')
app.get('/health', async (req, res) => {
    const db = await query('SELECT 1 AS ok')
    res.status(db ? 200 : 503).json({ ok: !!db })
})

// Product photos. File names are random and change on every upload, so they can be cached for good.
const {PRODUCT_DIR, LOGO_DIR, QR_DIR} = require('./core/productImages')
app.use('/uploads/products', express.static(PRODUCT_DIR, { index: false, dotfiles: 'ignore', maxAge: '365d', immutable: true }))
app.use('/uploads/logos', express.static(LOGO_DIR, { index: false, dotfiles: 'ignore', maxAge: '365d', immutable: true }))
app.use('/uploads/qr', express.static(QR_DIR, { index: false, dotfiles: 'ignore', maxAge: '365d', immutable: true }))

/**
 * Express 4 does not catch rejected promises from async handlers; an uncaught rejection
 * crashes the whole Node process. Route them to the error handler instead.
 */
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

routes.forEach(route => {
    if( !route ) return false
    app[route.method](route.path, ...(route.middlewares || []).map(wrap), wrap(route.callback))
})

app.use((err, req, res, next) => {
    console.error( err )
    if( res.headersSent ) return next(err)
    res.status(500).json({ severity: 'error', message: "Something went wrong" })
})

// Release stock held by online orders whose payment was never completed
const {sweepUnpaidOrders} = require('./core/payments')
const {sweepSubscriptionPayments} = require('./core/subscriptions')
setInterval(() => {
    sweepUnpaidOrders().catch(e => console.error('Unpaid order sweep failed:', e.message))
    sweepSubscriptionPayments().catch(e => console.error('Plan payment sweep failed:', e.message))
}, 5 * 60 * 1000).unref()

const {sweepCustomerAuth} = require('./core/customerAuth')
// Expired sign-ins and reset links are useless; clear them out once an hour
setInterval(() => {
    query(`DELETE FROM user_sessions WHERE expires < ?`, [Date.now()]).catch(() => {})
    query(`DELETE FROM password_resets WHERE expires < ?`, [Date.now() - 24 * 60 * 60 * 1000]).catch(() => {})
    sweepCustomerAuth().catch(() => {})
}, 60 * 60 * 1000).unref()

const server = app.listen( process.env.APP_PORT, () => {
    console.log( `Connect My Service POS server is running on port ${process.env.APP_PORT}` )
} )

// Finish requests in progress before stopping (PM2 restarts, deploys)
const shutdown = (signal) => {
    console.log(`${signal} received, shutting down`)
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 10000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
