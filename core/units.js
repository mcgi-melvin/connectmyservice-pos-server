/**
 * Selling units: the ways a product can be sold (Piece, Pack, Dozen, Box, kg …).
 * Each unit has its own price and takes units_per base units from stock per sale.
 * Prices always come from here (the database), never from the client.
 */
const {query, withTransaction} = require("./db")

const BASE_UNITS = ['pc', 'kg', 'g', 'L', 'ml', 'm']
const MAX_UNITS = 10
const MAX_PRICE = 10000000
const MAX_UNITS_PER = 1000000

const money = (value) => Math.round(Number(value || 0) * 100) / 100
const roundQty = (value) => Math.round(Number(value || 0) * 1000) / 1000
const hasDecimals = (n, places) => Math.abs(Math.round(n * 10 ** places) - n * 10 ** places) > 1e-6

const cleanText = (value, max) => {
    if( typeof value === 'number' ) value = String(value)
    if( typeof value !== 'string' ) return ''
    const text = value.trim().replace(/\s+/g, ' ')
    return text.length > max ? null : text
}

/** Public shape of a unit row */
const unitView = (u) => ({
    ID: String(u.ID),
    name: u.name,
    units_per: Number(u.units_per),
    price: money(u.price),
    barcode: u.barcode || null,
    is_default: !!Number(u.is_default),
    sort: Number(u.sort),
})

/** Active units of every product in a shop, grouped by product ID, default unit first */
const unitsForShop = async (shop_id) => {
    const rows = await query(
        `SELECT ID, product_id, name, units_per, price, barcode, is_default, sort FROM product_units
         WHERE shop_id = ? AND archived = 0 ORDER BY is_default DESC, sort ASC, units_per ASC`,
        [shop_id]
    ) || []
    const byProduct = new Map()
    for( const row of rows ) {
        if( !byProduct.has(row.product_id) ) byProduct.set(row.product_id, [])
        byProduct.get(row.product_id).push(unitView(row))
    }
    return byProduct
}

/**
 * Checks a sale quantity for a product: whole numbers only, unless the product allows decimals
 * (up to 3 places, e.g. 0.25 kg). Returns the number or null.
 */
const parseQuantity = (value, product, max) => {
    const n = Number(value)
    if( !Number.isFinite(n) || n <= 0 || n > max ) return null
    if( Number(product.allow_decimal) ) return hasDecimals(n, 3) ? null : roundQty(n)
    return Number.isInteger(n) ? n : null
}

/** Name printed on receipts: the default unit uses the plain product name */
const lineName = (product, unit) => Number(unit.is_default) ? product.name : `${product.name} (${unit.name})`

/**
 * Builds one sold line from the database: { product_id, unit_id, quantity, modifiers?: [optionId], note? }.
 * Returns { item } or { error, product, message } where error is 'product' | 'archived' | 'unit' | 'quantity' | 'modifiers'
 * (message explains 'modifiers' errors). The line price includes the add-ons picked.
 */
const resolveLine = async (shop_id, line, maxQuantity) => {
    const product_id = line && typeof line.product_id === 'string' ? line.product_id : null
    const unit_id = line && (typeof line.unit_id === 'string' || typeof line.unit_id === 'number') ? String(line.unit_id) : null
    if( !product_id || !unit_id || !/^\d{1,20}$/.test(unit_id) ) return { error: 'product' }

    const product = (await query(`SELECT * FROM products WHERE ID = ? AND shop_id = ?`, [product_id, shop_id]) || [])[0]
    if( !product ) return { error: 'product' }
    if( Number(product.archived) ) return { error: 'archived', product }
    const unit = (await query(`SELECT * FROM product_units WHERE ID = ? AND product_id = ? AND archived = 0`, [unit_id, product_id]) || [])[0]
    if( !unit ) return { error: 'unit', product }
    const quantity = parseQuantity(line.quantity === undefined ? 1 : line.quantity, product, maxQuantity)
    if( quantity === null ) return { error: 'quantity', product }
    // Required here (not at the top) because modifiers.js loads after this file
    const extras = await require("./modifiers").resolveModifiers(shop_id, product, line.modifiers, line.note)
    if( extras.error ) return { error: 'modifiers', product, message: extras.error }

    const units_per = Number(unit.units_per)
    return {
        item: {
            product_id,
            product_name: lineName(product, unit),
            unit_id: String(unit.ID),
            unit_name: unit.name,
            units_per,
            price: money(Number(unit.price) + extras.extra),
            modifiers: extras.modifiers,
            note: extras.note || null,
            cost: product.cost === null || product.cost === undefined ? null : money(Number(product.cost) * units_per),
            quantity,
        }
    }
}

/**
 * Validates a full list of units for a product.
 * Returns { units } (clean, one default) or { error }.
 */
const validateUnits = async (shop_id, product, input) => {
    if( !Array.isArray(input) ) return { error: "Units must be a list" }
    if( input.length > MAX_UNITS ) return { error: `A product can have up to ${MAX_UNITS} selling units` }
    const wholeUnits = (product.base_unit || 'pc') === 'pc'
    const units = []
    for( const [i, raw] of input.entries() ) {
        const n = i + 1
        if( !raw || typeof raw !== 'object' ) return { error: `Unit ${n} is invalid` }
        const name = cleanText(raw.name, 40)
        if( !name ) return { error: `Unit ${n} needs a name (max 40 characters)` }
        const units_per = Number(raw.units_per === undefined || raw.units_per === null || raw.units_per === '' ? 1 : raw.units_per)
        if( !Number.isFinite(units_per) || units_per <= 0 || units_per > MAX_UNITS_PER || hasDecimals(units_per, 3) )
            return { error: `${name}: amount per sale must be more than 0` }
        if( wholeUnits && !Number.isInteger(units_per) ) return { error: `${name}: pieces per sale must be a whole number` }
        const price = Number(raw.price)
        if( raw.price === null || raw.price === '' || !Number.isFinite(price) || price < 0 || price > MAX_PRICE )
            return { error: `${name}: enter a price` }
        const barcode = raw.barcode === undefined || raw.barcode === null ? '' : cleanText(raw.barcode, 100)
        if( barcode === null ) return { error: `${name}: barcode is too long` }
        const ID = raw.ID === undefined || raw.ID === null || raw.ID === '' ? null : String(raw.ID)
        if( ID !== null && !/^\d{1,20}$/.test(ID) ) return { error: `${name}: invalid unit` }
        units.push({ ID, name, units_per: roundQty(units_per), price: money(price), barcode: barcode || null, is_default: !!raw.is_default })
    }

    const names = new Set()
    for( const u of units ) {
        const key = u.name.toLowerCase()
        if( names.has(key) ) return { error: `Two units are named ${u.name}` }
        names.add(key)
    }
    const barcodes = units.filter(u => u.barcode).map(u => u.barcode)
    if( new Set(barcodes).size !== barcodes.length ) return { error: "Two units have the same barcode" }
    for( const code of barcodes ) {
        const usedByProduct = (await query(`SELECT name FROM products WHERE shop_id = ? AND barcode = ? LIMIT 1`, [shop_id, code]) || [])[0]
        if( usedByProduct ) return { error: `Barcode ${code} is already used by ${usedByProduct.name}` }
        const usedByUnit = (await query(
            `SELECT p.name FROM product_units u INNER JOIN products p ON p.ID = u.product_id
             WHERE u.shop_id = ? AND u.barcode = ? AND u.archived = 0 AND u.product_id <> ? LIMIT 1`,
            [shop_id, code, product.ID || '']
        ) || [])[0]
        if( usedByUnit ) return { error: `Barcode ${code} is already used by ${usedByUnit.name}` }
    }

    if( units.length ) {
        const defaults = units.filter(u => u.is_default)
        units.forEach(u => u.is_default = false)
        ;(defaults[0] || units[0]).is_default = true
    }
    return { units }
}

/**
 * Replaces a product's units with a validated list (from validateUnits).
 * Units left out are archived (past sales keep their own copy). Price changes are kept in history.
 * Returns a short summary of what changed, for the activity log.
 */
const saveUnits = async (shop_id, product_id, units, user_id) => withTransaction(async (q) => {
    const existing = await q(`SELECT * FROM product_units WHERE product_id = ? AND shop_id = ? FOR UPDATE`, [product_id, shop_id])
    const byId = new Map(existing.map(u => [String(u.ID), u]))
    const kept = new Set()
    const changes = []

    for( const [sort, unit] of units.entries() ) {
        // Re-use an existing unit by ID, or an archived one with the same name
        let current = unit.ID ? byId.get(unit.ID) : null
        if( !current ) current = existing.find(u => !kept.has(String(u.ID)) && u.name.toLowerCase() === unit.name.toLowerCase() && (Number(u.archived) || !unit.ID))
        if( current && !kept.has(String(current.ID)) ) {
            kept.add(String(current.ID))
            await q(
                `UPDATE product_units SET name = ?, units_per = ?, price = ?, barcode = ?, is_default = ?, sort = ?, archived = 0 WHERE ID = ?`,
                [unit.name, unit.units_per, unit.price, unit.barcode, unit.is_default ? 1 : 0, sort, current.ID]
            )
            if( money(current.price) !== unit.price || Number(current.archived) ) {
                await q(`INSERT INTO product_unit_prices (unit_id, product_id, price, user_id) VALUES (?, ?, ?, ?)`, [current.ID, product_id, unit.price, user_id])
                changes.push(`${unit.name} ₱${unit.price.toFixed(2)}`)
            } else if( current.name !== unit.name || Number(current.units_per) !== unit.units_per ) {
                changes.push(`${unit.name} updated`)
            }
            continue
        }
        const ID = (await q(`SELECT UUID_SHORT() AS id`))[0].id
        await q(
            `INSERT INTO product_units (ID, shop_id, product_id, name, units_per, price, barcode, is_default, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [ID, shop_id, product_id, unit.name, unit.units_per, unit.price, unit.barcode, unit.is_default ? 1 : 0, sort]
        )
        kept.add(String(ID))
        await q(`INSERT INTO product_unit_prices (unit_id, product_id, price, user_id) VALUES (?, ?, ?, ?)`, [ID, product_id, unit.price, user_id])
        changes.push(`added ${unit.name} ₱${unit.price.toFixed(2)}`)
    }

    for( const u of existing ) {
        if( kept.has(String(u.ID)) || Number(u.archived) ) continue
        await q(`UPDATE product_units SET archived = 1, is_default = 0 WHERE ID = ?`, [u.ID])
        changes.push(`removed ${u.name}`)
    }
    return changes
})

/**
 * Sets one unit's price by name, adding the unit if it doesn't exist (used by the spreadsheet import).
 * Other units are left as they are.
 */
const upsertUnit = async (shop_id, product, { name, units_per, price }, user_id) => {
    const current = await query(`SELECT * FROM product_units WHERE product_id = ? AND archived = 0 ORDER BY is_default DESC, sort ASC`, [product.ID]) || []
    const list = current.map(u => ({ ID: String(u.ID), name: u.name, units_per: Number(u.units_per), price: money(u.price), barcode: u.barcode, is_default: !!Number(u.is_default) }))
    const match = list.find(u => u.name.toLowerCase() === name.toLowerCase())
    if( match ) {
        if( match.price === money(price) && match.units_per === roundQty(units_per) ) return { changes: [] }
        match.price = price
        match.units_per = units_per
    } else {
        list.push({ name, units_per, price, is_default: !list.length })
    }
    const checked = await validateUnits(shop_id, product, list)
    if( checked.error ) return { error: checked.error }
    return { changes: await saveUnits(shop_id, product.ID, checked.units, user_id) }
}

module.exports = { BASE_UNITS, MAX_UNITS, money, roundQty, cleanText, unitView, unitsForShop, parseQuantity, lineName, resolveLine, validateUnits, saveUnits, upsertUnit }
