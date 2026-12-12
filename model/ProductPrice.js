const Model = require("../core/model");
const {query} = require("../core/db");

class ProductPrice extends Model {
    _table = "product_prices"
    _primary_key = "ID"
    _columns = ['ID', 'value', 'type', 'product_id', 'date_created']

    static TYPES = ['price', 'price_per_pack']

    /**
     * Every price of every product in a shop, newest first
     */
    async getAllForShop( shop_id ) {
        return await query(
            `SELECT ${this._table}.* FROM ${this._table}
             INNER JOIN products ON ${this._table}.product_id = products.ID
             WHERE products.shop_id=? ORDER BY ${this._table}.date_created DESC`,
            [shop_id]
        )
    }

    /**
     * Latest price of a product for a price type, or null
     */
    async getLatest( product_id, type ) {
        const result = await query(`SELECT * FROM ${this._table} WHERE product_id=? AND type=? ORDER BY date_created DESC LIMIT 1`, [product_id, type])
        return result && result.length ? result[0] : null
    }
}

module.exports = ProductPrice
