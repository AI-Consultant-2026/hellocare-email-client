import { DataTypes, QueryInterface } from "sequelize";

module.exports = {
  up: async (queryInterface: QueryInterface) => {
    // Scheduled sending (2026-11-11): a draft campaign with scheduled_at set is sent by
    // the in-process scheduler once that time passes, as if scheduled_by had confirmed it.
    await queryInterface.addColumn("campaigns", "scheduled_at", { type: DataTypes.DATE, allowNull: true });
    await queryInterface.addColumn("campaigns", "scheduled_by", { type: DataTypes.UUID, allowNull: true });
  },
  down: async (queryInterface: QueryInterface) => {
    await queryInterface.removeColumn("campaigns", "scheduled_by");
    await queryInterface.removeColumn("campaigns", "scheduled_at");
  },
};
