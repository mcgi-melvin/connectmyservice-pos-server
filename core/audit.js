/**
 * Shop activity log. Records who changed what; never blocks or fails the request.
 */
const {query} = require("./db")

const audit = (req, action, entity, entity_id, summary, details) => {
    const shop_id = req.shop && req.shop.ID
    if( !shop_id ) return
    record(shop_id, req.user ? req.user.ID : null, action, entity, entity_id, summary, details)
}

const record = (shop_id, user_id, action, entity, entity_id, summary, details) => {
    query(
        `INSERT INTO audit_log (shop_id, user_id, action, entity, entity_id, summary, details) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [shop_id, user_id || null, action, entity, entity_id ? String(entity_id) : null, String(summary).slice(0, 255),
            details === undefined ? null : JSON.stringify(details).slice(0, 5000)]
    ).catch(() => {})
}

module.exports = { audit, record }
