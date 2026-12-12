/**
 * Stock tracking, counted in the product's base unit (pieces, kg, L …). Only products with track_stock = 1 are counted.
 * A sold line takes quantity × units_per base units (a pack of 12 takes 12). Every change is written to stock_movements.
 * All functions take q, a transaction query function from withTransaction.
 */
const REASONS = ['sale', 'online_order', 'order_cancelled', 'restock', 'adjustment', 'damaged', 'return', 'initial']
const MAX_STOCK = 10000000

const roundQty = (n) => Math.round(Number(n || 0) * 1000) / 1000

class OutOfStockError extends Error {
    constructor(name, available) {
        super(available > 0 ? `Only ${available} of ${name} left in stock` : `${name} is out of stock`)
        this.userMessage = this.message
    }
}

/** Base units a sold line takes. units_per is the snapshot saved on the line. */
const unitsFor = (line) => roundQty(Number(line.quantity) * (Number(line.units_per) > 0 ? Number(line.units_per) : 1))

/**
 * Changes one product's stock by delta (negative to remove).
 * requireAvailable: refuse (throw OutOfStockError) instead of going below zero.
 * Returns { stock_before, stock_after, threshold, name } or null when the product doesn't track stock.
 */
const changeStock = async (q, { shop_id, product_id, delta, reason, reference = null, note = null, user_id = null, requireAvailable = false }) => {
    const product = (await q(
        `SELECT ID, name, track_stock, stock, low_stock_threshold FROM products WHERE ID = ? AND shop_id = ? FOR UPDATE`,
        [product_id, shop_id]
    ))[0]
    if( !product || !Number(product.track_stock) || !delta ) return null

    const before = Number(product.stock)
    if( requireAvailable && delta < 0 && roundQty(before + delta) < 0 ) throw new OutOfStockError(product.name, Math.max(0, before))
    const after = roundQty(Math.max(-MAX_STOCK, Math.min(MAX_STOCK, before + delta)))

    await q(`UPDATE products SET stock = ? WHERE ID = ?`, [after, product_id])
    await q(
        `INSERT INTO stock_movements (shop_id, product_id, quantity_change, stock_after, reason, note, reference, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [shop_id, product_id, roundQty(after - before), after, reason, note, reference, user_id]
    )
    return { product_id, name: product.name, stock_before: before, stock_after: after, threshold: Number(product.low_stock_threshold) }
}

/** Total base units per product for a list of lines */
const unitsByProduct = (lines) => {
    const byProduct = new Map()
    for( const line of lines ) byProduct.set(line.product_id, roundQty((byProduct.get(line.product_id) || 0) + unitsFor(line)))
    return byProduct
}

/**
 * Takes the stock for a list of sold lines ({ product_id, units_per, quantity }).
 * Returns the products that just dropped to or below their low-stock threshold.
 */
const takeStock = async (q, shop_id, lines, { reason, reference, user_id, requireAvailable = false }) => {
    const lowStock = []
    // Grouped by product so a piece line and a pack line of the same product are checked together
    for( const [product_id, units] of unitsByProduct(lines) ) {
        const change = await changeStock(q, { shop_id, product_id, delta: -units, reason, reference, user_id, requireAvailable })
        if( change && change.stock_before > change.threshold && change.stock_after <= change.threshold ) lowStock.push(change)
    }
    return lowStock
}

/** Puts back stock for lines (used when a reserved online order is cancelled) */
const returnStock = async (q, shop_id, lines, { reason = 'order_cancelled', reference, user_id }) => {
    for( const [product_id, units] of unitsByProduct(lines) ) await changeStock(q, { shop_id, product_id, delta: units, reason, reference, user_id })
}

module.exports = { REASONS, MAX_STOCK, OutOfStockError, roundQty, unitsFor, changeStock, takeStock, returnStock }
