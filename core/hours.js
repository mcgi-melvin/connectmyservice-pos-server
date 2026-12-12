/**
 * Weekly opening hours and order times (the browser mirrors this in core/hours.ts).
 *
 * shops.hours is a JSON array of 7 entries, Sunday first. Each is null (closed that day) or
 * { open: 'HH:MM', close: 'HH:MM' }. A close time at or before the open time runs past midnight
 * (e.g. 18:00–02:00); 00:00–00:00 is open all day. NULL hours = always open.
 *
 * Shops are in the Philippines, which has no daylight saving: local time is always UTC+8.
 */
const OFFSET_MINUTES = 8 * 60
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const TIME = /^([01][0-9]|2[0-3]):([0-5][0-9])$/
const MAX_AHEAD_DAYS = 7

const toMinutes = (time) => {
    const m = TIME.exec(time)
    return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

/** {day (0 = Sunday), minutes since local midnight} in shop time */
const localParts = (date) => {
    const local = new Date(date.getTime() + OFFSET_MINUTES * 60000)
    return { day: local.getUTCDay(), minutes: local.getUTCHours() * 60 + local.getUTCMinutes() }
}

const parseHours = (value) => {
    let hours = value
    if( typeof hours === 'string' ) {
        try { hours = JSON.parse(hours) } catch (_) { return null }
    }
    return Array.isArray(hours) && hours.length === 7 ? hours : null
}

/** Settings input → {hours} (null = always open) or {error} */
const validateHours = (raw) => {
    if( raw === null || raw === undefined || raw === '' ) return { hours: null }
    if( !Array.isArray(raw) || raw.length !== 7 ) return { error: "Opening hours need an entry for each day" }
    const hours = []
    for( let day = 0; day < 7; day++ ) {
        const entry = raw[day]
        if( entry === null || entry === false ) { hours.push(null); continue }
        if( typeof entry !== 'object' || toMinutes(entry.open) === null || toMinutes(entry.close) === null )
            return { error: `Check the hours for ${DAY_NAMES[day]}` }
        hours.push({ open: entry.open, close: entry.close })
    }
    if( hours.every(h => h === null) ) return { error: "Open the shop on at least one day, or turn off opening hours" }
    return { hours }
}

/** Is the shop open at this moment? */
const isOpenAt = (rawHours, date = new Date()) => {
    const hours = parseHours(rawHours)
    if( !hours ) return true
    const { day, minutes } = localParts(date)
    const today = hours[day]
    if( today ) {
        const open = toMinutes(today.open), close = toMinutes(today.close)
        if( close > open ? minutes >= open && minutes < close : minutes >= open ) return true
    }
    // Yesterday's hours may run past midnight
    const yesterday = hours[(day + 6) % 7]
    if( yesterday ) {
        const open = toMinutes(yesterday.open), close = toMinutes(yesterday.close)
        if( close <= open && minutes < close ) return true
    }
    return false
}

/** "2:30 PM" in shop time */
const formatTime = (date) => {
    const { minutes } = localParts(new Date(date))
    const h = Math.floor(minutes / 60), m = minutes % 60
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** "today, 2:30 PM" / "tomorrow, 9:00 AM" / "Fri, 9:00 AM" */
const formatWhen = (date, now = new Date()) => {
    const dayNumber = (d) => Math.floor((d.getTime() + OFFSET_MINUTES * 60000) / 86400000)
    const diff = dayNumber(new Date(date)) - dayNumber(now)
    const day = diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : DAY_NAMES[localParts(new Date(date)).day].slice(0, 3)
    return `${day}, ${formatTime(date)}`
}

/**
 * Checks a customer's chosen time ({scheduled}: a Date, or null for as soon as possible).
 * Returns {scheduled} or {error}.
 */
const checkOrderTime = (shop, raw, now = new Date()) => {
    const hours = parseHours(shop.hours)
    const prep = Number(shop.prep_minutes) || 0
    if( raw === undefined || raw === null || raw === '' || raw === 'asap' ) {
        if( isOpenAt(hours, now) ) return { scheduled: null }
        return { error: Number(shop.order_ahead)
            ? "The shop is closed right now. Choose a later time for your order."
            : "The shop is closed right now. Please order again when it's open." }
    }
    if( !Number(shop.order_ahead) ) return { error: "This shop doesn't take orders for later" }
    const scheduled = new Date(raw)
    if( typeof raw !== 'string' || Number.isNaN(scheduled.getTime()) ) return { error: "Choose a valid time" }
    // A few minutes' grace for the time spent filling in the form
    if( scheduled.getTime() < now.getTime() + (prep - 10) * 60000 ) return { error: "That time is too soon. Please choose a later one." }
    if( scheduled.getTime() > now.getTime() + MAX_AHEAD_DAYS * 86400000 ) return { error: `You can order up to ${MAX_AHEAD_DAYS} days ahead` }
    if( !isOpenAt(hours, scheduled) ) return { error: "The shop is closed at that time. Please choose another." }
    return { scheduled }
}

module.exports = { DAY_NAMES, MAX_AHEAD_DAYS, parseHours, validateHours, isOpenAt, formatTime, formatWhen, checkOrderTime }
