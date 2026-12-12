/**
 * Online ordering settings that need more than a simple check: delivery areas and contact links.
 */
const {money} = require("./orders")

const MAX_ZONES = 30

const parseZones = (value) => {
    let zones = value
    if( typeof zones === 'string' ) {
        try { zones = JSON.parse(zones) } catch (_) { return [] }
    }
    return Array.isArray(zones) ? zones.map(z => ({ name: String(z.name || ''), fee: money(z.fee) })).filter(z => z.name) : []
}

/** [{name, fee}] → {zones} (null when empty) or {error} */
const validateZones = (raw) => {
    if( raw === null || raw === undefined || raw === '' ) return { zones: null }
    if( !Array.isArray(raw) ) return { error: "Invalid delivery areas" }
    if( raw.length > MAX_ZONES ) return { error: `You can add up to ${MAX_ZONES} delivery areas` }
    const zones = [], seen = new Set()
    for( const zone of raw ) {
        const name = typeof zone?.name === 'string' ? zone.name.trim().replace(/\s+/g, ' ') : ''
        if( !name ) continue
        if( name.length > 60 ) return { error: `"${name.slice(0, 20)}…" is too long (max 60 characters)` }
        if( seen.has(name.toLowerCase()) ) return { error: `"${name}" is listed twice` }
        const fee = Number(zone.fee === '' || zone.fee === null ? 0 : zone.fee)
        if( !Number.isFinite(fee) || fee < 0 || fee > 100000 ) return { error: `Invalid fee for ${name}` }
        seen.add(name.toLowerCase())
        zones.push({ name, fee: money(fee) })
    }
    return { zones: zones.length ? zones : null }
}

/**
 * Facebook page for the Message button: a page username, or an m.me / facebook.com link.
 * Returns {value} (the username, null when blank) or {error}.
 */
const cleanMessenger = (raw) => {
    if( raw === null || raw === undefined ) return { value: null }
    if( typeof raw !== 'string' ) return { error: "Invalid Messenger page" }
    let value = raw.trim()
    if( !value ) return { value: null }
    const link = /^(?:https?:\/\/)?(?:www\.|m\.)?(?:m\.me|facebook\.com|fb\.com|messenger\.com\/t)\/([^/?#]+)/i.exec(value)
    if( link ) value = link[1]
    value = value.replace(/^@/, '')
    if( !/^[A-Za-z0-9.\-_]{3,100}$/.test(value) ) return { error: "Enter your Facebook page's username or its m.me link" }
    return { value }
}

/** Viber number: {value} (null when blank) or {error} */
const cleanViber = (raw) => {
    if( raw === null || raw === undefined ) return { value: null }
    if( typeof raw !== 'string' ) return { error: "Invalid Viber number" }
    const value = raw.trim()
    if( !value ) return { value: null }
    if( !/^\+?[0-9\s-]{10,20}$/.test(value) ) return { error: "Enter the Viber number, e.g. 0917 123 4567" }
    return { value }
}

module.exports = { parseZones, validateZones, cleanMessenger, cleanViber }
