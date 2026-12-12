const Model = require("../core/model");

class ProductOption extends Model {
    _table = "product_options"
    _columns = ['ID', 'name', 'value', 'product_id', 'date_created']
}

module.exports = ProductOption
