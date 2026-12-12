/**
 * Senior citizen (RA 9994) and PWD (RA 10754) discounts at the register.
 *
 * - The discount is 20%. In a VAT-registered shop prices include 12% VAT, and the cardholder's purchase is
 *   VAT-exempt: the VAT is taken out first, then 20% off the VAT-exclusive price.
 *   e.g. ₱112.00 → ₱100.00 without VAT (₱12.00 VAT exempt) → ₱20.00 discount → ₱80.00 due.
 * - Restaurants and cafés: when cardholders share a bill with others, only their share is discounted
 *   (bill ÷ diners × cardholders), as the DTI/DOH/DOF guidelines describe for group meals.
 * - Service charge (dine-in) is worked out on the bill after the discount.
 *
 * The browser mirrors this in store-pos/src/core/discounts.ts, so both show the same total.
 */
const {money} = require("./units")

const RATE = 0.20
const VAT = 0.12
const KINDS = ['senior', 'pwd']
const MAX_HOLDERS = 20
const MAX_PARTY = 100

/**
 * Checks the cardholders and party size sent with a sale.
 * groupMeal: the shop serves diners (restaurants and cafés), so a party size applies.
 * Returns {holders, party_size} or {error}.
 */
const validateDiscount = (rawHolders, rawParty, groupMeal) => {
    let holders = rawHolders
    if( holders === undefined || holders === null || holders === '' ) return {holders: [], party_size: null}
    // urlencoded bodies turn arrays into objects
    if( typeof holders === 'object' && !Array.isArray(holders) ) holders = Object.values(holders)
    if( !Array.isArray(holders) || holders.length > MAX_HOLDERS ) return {error: "Invalid senior / PWD details"}
    if( !holders.length ) return {holders: [], party_size: null}

    const clean = []
    for( const holder of holders ) {
        if( !holder || typeof holder !== 'object' ) return {error: "Invalid senior / PWD details"}
        if( !KINDS.includes(holder.kind) ) return {error: "Choose senior citizen or PWD for each card"}
        const name = typeof holder.name === 'string' ? holder.name.trim().replace(/\s+/g, ' ') : ''
        const id_no = typeof holder.id_no === 'string' ? holder.id_no.trim().replace(/\s+/g, ' ') : ''
        if( name.length < 2 || name.length > 100 ) return {error: "Enter the cardholder's name (2 to 100 characters)"}
        if( !id_no || id_no.length > 40 ) return {error: `Enter the ${holder.kind === 'pwd' ? 'PWD' : 'senior citizen'} ID number for ${name} (up to 40 characters)`}
        if( clean.some(h => h.kind === holder.kind && h.id_no.toLowerCase() === id_no.toLowerCase()) )
            return {error: `ID ${id_no} was entered twice`}
        clean.push({kind: holder.kind, name, id_no})
    }

    let party_size = null
    if( groupMeal ) {
        party_size = rawParty === undefined || rawParty === null || rawParty === '' ? clean.length : Number(rawParty)
        if( !Number.isInteger(party_size) || party_size < clean.length || party_size > MAX_PARTY )
            return {error: `Diners must be a whole number from ${clean.length} to ${MAX_PARTY}`}
    }
    return {holders: clean, party_size}
}

/**
 * The money side of a sale.
 * Returns {subtotal, vat_exempt, discount, service_charge, total}
 */
const saleTotals = ({subtotal, holders = [], party_size = null, vatRegistered = false, serviceChargeRate = 0}) => {
    subtotal = money(subtotal)
    let vat_exempt = 0, discount = 0
    if( holders.length ) {
        const share = party_size ? Math.min(1, holders.length / party_size) : 1
        const base = money(subtotal * share)
        if( vatRegistered ) {
            const net = base / (1 + VAT)
            vat_exempt = money(base - net)
            discount = money(net * RATE)
        } else {
            discount = money(base * RATE)
        }
    }
    const due = money(subtotal - vat_exempt - discount)
    const service_charge = money(due * serviceChargeRate / 100)
    return {subtotal, vat_exempt, discount, service_charge, total: money(due + service_charge)}
}

module.exports = {validateDiscount, saleTotals, KINDS}
