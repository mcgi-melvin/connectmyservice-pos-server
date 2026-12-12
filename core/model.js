const {query} = require("./db");

/**
 * Base model.
 *
 * Every subclass must list its real table columns in `_columns`.
 * Only those keys can be loaded from input, written to the DB, or used in WHERE clauses,
 * because column names are placed directly into SQL (only values use placeholders).
 */
class Model {
    _table = ""
    _primary_key = "ID"
    _columns = []

    loadModel( data = {} ) {
        for ( let [key, value] of Object.entries(data || {}) ) {
            if( this._columns.includes(key) )
                this[key] = value
        }
    }

    getData() {
        const newAttributes = {}

        for ( let column of this._columns ) {
            if( !Object.prototype.hasOwnProperty.call(this, column) ) continue
            const value = this[column]
            if( typeof value === 'function' ) continue
            if( !value ) continue
            newAttributes[column] = value
        }

        return newAttributes
    }

    _assertColumns( keys ) {
        for ( let key of keys ) {
            if( !this._columns.includes(key) )
                throw new Error(`Invalid column "${key}" for table ${this._table}`)
        }
    }

    async get( where = {}, isSingle = true ) {
        this._assertColumns(Object.keys(where))
        const result = await query(`SELECT * FROM ${this._table} WHERE ${Object.keys(where).map(key => `${key}=?`).join(" AND ")} ORDER BY date_created DESC`, Object.values(where))
        if( result ) {
            if( isSingle ) {
                return result[0]
            } else {
                return result
            }
        }
        return false
    }

    /**
     * All rows, optionally filtered (e.g. { shop_id }). Rows from shop-owned tables
     * should always be read with a shop_id filter.
     */
    async getAll( where = {} ) {
        const keys = Object.keys(where)
        this._assertColumns(keys)
        if( !keys.length ) return await query(`SELECT * FROM ${this._table}`)
        return await query(`SELECT * FROM ${this._table} WHERE ${keys.map(key => `${key}=?`).join(" AND ")}`, Object.values(where))
    }

    async save() {
        const data = this.getData()
        return await query(`INSERT INTO ${this._table} (${Object.keys(data).join(", ")}) VALUES (${Object.keys(data).map(item => `:${item}`).toString()})`, data)
    }

    async update() {
        const data = this.getData()
        return await query(`UPDATE ${this._table} SET ${Object.keys(data).filter(item => item !== this._primary_key).map(item => `${item}=:${item}`).toString()} WHERE ${this._primary_key}=:${this._primary_key}`, data)
    }
}

module.exports = Model
