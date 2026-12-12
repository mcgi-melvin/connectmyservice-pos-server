/**
 * Minimal in-memory rate limiter (per client IP + route).
 * If the app runs behind a reverse proxy, set TRUST_PROXY in .env so req.ip is the real client IP.
 */
const rateLimit = ({ windowMs, max, message = "Too many attempts, please try again later." }) => {
    const hits = new Map()

    setInterval(() => {
        const now = Date.now()
        for ( let [key, entry] of hits ) if( entry.reset <= now ) hits.delete(key)
    }, windowMs).unref()

    return (req, res, next) => {
        const key = `${req.ip}|${req.path}`
        const now = Date.now()
        let entry = hits.get(key)

        if( !entry || entry.reset <= now ) {
            entry = { count: 0, reset: now + windowMs }
            hits.set(key, entry)
        }

        entry.count++

        if( entry.count > max ) {
            res.set('Retry-After', Math.ceil((entry.reset - now) / 1000))
            return res.status(429).json({ severity: 'error', message })
        }

        next()
    }
}

module.exports = { rateLimit }
