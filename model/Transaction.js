const Model = require("../core/model"),
    {query} = require("../core/db"),
    TransactionItem = require("./TransactionItem"),
    {withModifiers} = require("../core/modifiers")

class Transaction extends Model {
    /** MySQL returns JSON columns parsed; MariaDB stores them as text */
    static clean( row ) {
        if( row && typeof row.discount_holders === 'string' ) {
            try { row.discount_holders = JSON.parse(row.discount_holders) } catch (_) { row.discount_holders = null }
        }
        return row
    }

    _table = "transactions"
    _columns = ['ID', 'receipt_no', 'public_token', 'shop_id', 'user_id', 'amount_paid', 'source', 'order_type', 'table_no', 'service_charge', 'discount_holders', 'party_size', 'vat_exempt', 'discount', 'date_created']
    __transactionItems = new TransactionItem()

    async save() {
        const data = this.getData()
        await query(`INSERT INTO ${this._table} (${Object.keys(data).toString()}) VALUES (${Object.keys(data).map(item => `:${item}`).toString()})`, data)
        const res = await query(`SELECT * FROM ${this._table} WHERE ${Object.keys(data).map(item => `${item}=:${item}`).join(" AND ")} ORDER BY date_created DESC LIMIT 1`, data)
        if( res && res.length ) return res[0]
        return false
    }

    /**
     * Get Transaction including its Items
     * @returns {Promise<object|false>}
     */
    async get( where = {} ) {
        this._assertColumns(Object.keys(where))
        const result = await query(`SELECT * FROM ${this._table} WHERE ${Object.keys(where).map(key => `${key}=?`).join(" AND ")} ORDER BY date_created DESC LIMIT 1 `, Object.values(where))
        if( !result || !result.length ) return false
        const transaction = Transaction.clean(result[0])
        transaction.items = (await query(`SELECT * FROM ${this.__transactionItems._table} WHERE transaction_id=?`, [transaction.ID]) || []).map(withModifiers)
        return transaction
    }
}

module.exports = Transaction
