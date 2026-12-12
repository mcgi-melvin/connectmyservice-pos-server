const Model = require("../core/model")

class TransactionItem extends Model {
    _table = "transaction_items"
    _columns = ['ID', 'transaction_id', 'product_id', 'product_name', 'unit_id', 'unit_name', 'units_per', 'quantity', 'price', 'cost', 'price_type', 'modifiers', 'note', 'date_created']
}

module.exports = TransactionItem
