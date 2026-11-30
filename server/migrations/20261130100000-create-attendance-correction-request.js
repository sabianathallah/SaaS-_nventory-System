'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('AttendanceCorrectionRequests', {
      id:                  { type: Sequelize.INTEGER, primaryKey: true, autoIncrement: true, allowNull: false },
      userId:              { type: Sequelize.INTEGER, allowNull: false, references: { model: 'Users', key: 'id' }, onDelete: 'CASCADE', onUpdate: 'CASCADE' },
      date:                { type: Sequelize.DATEONLY, allowNull: false },
      attendanceId:        { type: Sequelize.INTEGER, allowNull: true, references: { model: 'Attendances', key: 'id' }, onDelete: 'SET NULL', onUpdate: 'CASCADE' },
      requestedCheckInAt:  { type: Sequelize.DATE, allowNull: false },
      requestedCheckOutAt: { type: Sequelize.DATE, allowNull: true },
      originalCheckInAt:   { type: Sequelize.DATE, allowNull: true },
      originalCheckOutAt:  { type: Sequelize.DATE, allowNull: true },
      originalStatus:      { type: Sequelize.STRING, allowNull: true },
      reason:              { type: Sequelize.TEXT, allowNull: false },
      evidence:            { type: Sequelize.TEXT, allowNull: false },
      proofUrl:            { type: Sequelize.STRING, allowNull: true },
      status:              { type: Sequelize.ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'), allowNull: false, defaultValue: 'PENDING' },
      reviewedBy:          { type: Sequelize.INTEGER, allowNull: true, references: { model: 'Users', key: 'id' }, onDelete: 'SET NULL', onUpdate: 'CASCADE' },
      reviewedAt:          { type: Sequelize.DATE, allowNull: true },
      reviewNote:          { type: Sequelize.TEXT, allowNull: true },
      companyId:           { type: Sequelize.INTEGER, allowNull: true },
      createdAt:           { type: Sequelize.DATE, allowNull: false },
      updatedAt:           { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.addIndex('AttendanceCorrectionRequests', ['userId', 'date'], { name: 'attendance_correction_requests_user_date_idx' });
    await queryInterface.addIndex('AttendanceCorrectionRequests', ['companyId', 'status'], { name: 'attendance_correction_requests_company_status_idx' });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('AttendanceCorrectionRequests');
    await queryInterface.sequelize.query('DROP TYPE IF EXISTS "enum_AttendanceCorrectionRequests_status";');
  },
};
