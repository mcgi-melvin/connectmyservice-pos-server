/**
 * Records a sale (register or completed online order) with a per-shop receipt number
 * and a secret token for the shareable receipt link.
 */
const crypto = require("crypto")
const {takeStock} = require("./stock")
const {storeModifiers} = require("./modifiers")

/**
 * q: transaction query function. items: [{ product_id, product_name, unit_id, unit_name, units_per, price, cost, quantity, modifiers?, note? }]
 * order_type / table_no / service_charge: restaurant and café sales (see shopTypes.registerProfile)
 * discount_holders / party_size / vat_exempt / discount: senior and PWD discount (see discounts.js)
 * customer_id: the shop's customer this sale belongs to (optional)
 * takeStockFor: stock reason ('sale') or null when stock was already taken (online orders reserve it at checkout)
 * Returns { ID, receipt_no, public_token, lowStock }
 */
const createSale = async (q, { shop_id, user_id, amount_paid, source = 'pos', items, takeStockFor = 'sale', order_type = null, table_no = null, service_charge = 0,
    discount_holders = null, party_size = null, vat_exempt = 0, discount = 0, customer_id = null }) => {
    const ID = crypto.randomBytes(20).toString('hex')
    const public_token = crypto.randomBytes(20).toString('hex')
    await q(
        `INSERT INTO transactions (ID, receipt_no, public_token, shop_id, user_id, amount_paid, source, order_type, table_no, service_charge,
                                   discount_holders, party_size, vat_exempt, discount, customer_id)
         SELECT ?, COALESCE(MAX(receipt_no), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM transactions WHERE shop_id = ?`,
        [ID, public_token, shop_id, user_id, amount_paid, source, order_type, table_no, service_charge,
            discount_holders ? JSON.stringify(discount_holders) : null, party_size, vat_exempt, discount, customer_id, shop_id]
    )
    for( const item of items ) {
        await q(
            `INSERT INTO transaction_items (transaction_id, product_id, product_name, unit_id, unit_name, units_per, quantity, price, cost, price_type, modifiers, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [ID, item.product_id, item.product_name, item.unit_id ?? null, item.unit_name ?? null, item.units_per ?? 1, item.quantity, item.price,
                item.cost ?? null, item.price_type ?? null, storeModifiers(item.modifiers), item.note || null]
        )
    }
    const lowStock = takeStockFor ? await takeStock(q, shop_id, items, { reason: takeStockFor, reference: ID, user_id }) : []
    const row = (await q(`SELECT receipt_no FROM transactions WHERE ID = ?`, [ID]))[0]
    return { ID, receipt_no: row.receipt_no, public_token, lowStock }
}

module.exports = { createSale }
