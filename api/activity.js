/**
 * Shop activity log (owners and managers): who changed products, prices, stock, settings, staff and orders.
 */
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")

const ENTITIES = ['product', 'category', 'modifier', 'shop', 'user', 'order', 'export']

module.exports = [
    {
        method: "get",
        path: "/activity",
        callback: async (req, res) => {
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50))
            const offset = Math.max(0, parseInt(req.query.offset, 10) || 0)
            const entity = ENTITIES.includes(req.query.entity) ? req.query.entity : null
            // LIMIT/OFFSET are validated integers, inlined because prepared statements reject them as strings
            const rows = await query(
                `SELECT a.ID, a.action, a.entity, a.entity_id, a.summary, a.date_created,
                        CONCAT_WS(' ', u.first_name, u.last_name) AS user_name, u.username
                 FROM audit_log a LEFT JOIN users u ON u.ID = a.user_id
                 WHERE a.shop_id = ? ${entity ? 'AND a.entity = ?' : ''}
                 ORDER BY a.date_created DESC, a.ID DESC LIMIT ${limit + 1} OFFSET ${offset}`,
                entity ? [req.shop.ID, entity] : [req.shop.ID]
            )
            if( !rows ) return res.status(500).json({ message: "Could not load the activity log" })
            res.json({ items: rows.slice(0, limit).map(r => ({ ...r, ID: String(r.ID) })), has_more: rows.length > limit })
        },
        middlewares: [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
    }
]
