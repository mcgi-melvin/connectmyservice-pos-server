/**
 * Stock held by online orders. Stock is reserved when the order is placed and returned
 * if it's cancelled. The amount returned is read from the order's own stock movements,
 * so it is exact even if pack sizes or tracking changed afterwards.
 */
const {changeStock} = require("./stock")

/** q: transaction query fn. Returns stock to products and clears the order's reservation flag (once). */
const returnReserved = async (q, order, user_id) => {
    const cleared = await q(`UPDATE orders SET stock_reserved = 0 WHERE ID = ? AND stock_reserved = 1`, [order.ID])
    if( !cleared.affectedRows ) return
    const taken = await q(
        `SELECT product_id, SUM(quantity_change) AS qty FROM stock_movements
         WHERE reference = ? AND reason = 'online_order' AND shop_id = ? GROUP BY product_id`,
        [order.ID, order.shop_id]
    )
    for( const row of taken ) {
        const qty = -Number(row.qty)
        if( qty > 0 ) await changeStock(q, { shop_id: order.shop_id, product_id: row.product_id, delta: qty, reason: 'order_cancelled', reference: order.ID, user_id })
    }
}

module.exports = { returnReserved }
