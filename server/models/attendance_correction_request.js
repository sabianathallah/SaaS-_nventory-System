'use strict';
const { Model } = require('sequelize');

// Koreksi Absen — pengajuan karyawan untuk hari yang sudah lewat (lupa
// check-in/out, aplikasi error, dll). Jam yang diajukan baru masuk ke record
// Attendance setelah di-approve reviewer LAIN (bukan diri sendiri). Jam asli
// sebelum koreksi disimpan di original* sebagai jejak audit.
module.exports = (sequelize, DataTypes) => {
  class AttendanceCorrectionRequest extends Model {
    static associate(models) {
      AttendanceCorrectionRequest.belongsTo(models.User, {
        foreignKey: { name: 'userId', allowNull: false },
        as: 'user',
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });
      AttendanceCorrectionRequest.belongsTo(models.User, {
        foreignKey: { name: 'reviewedBy', allowNull: true },
        as: 'reviewer',
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      });
      AttendanceCorrectionRequest.belongsTo(models.Attendance, {
        foreignKey: { name: 'attendanceId', allowNull: true },
        as: 'attendance',
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      });
    }
  }
  AttendanceCorrectionRequest.init({
    userId:              { type: DataTypes.INTEGER, allowNull: false },
    date:                { type: DataTypes.DATEONLY, allowNull: false },
    attendanceId:        { type: DataTypes.INTEGER, allowNull: true },
    requestedCheckInAt:  { type: DataTypes.DATE, allowNull: false },
    requestedCheckOutAt: { type: DataTypes.DATE, allowNull: true },
    originalCheckInAt:   { type: DataTypes.DATE, allowNull: true },
    originalCheckOutAt:  { type: DataTypes.DATE, allowNull: true },
    originalStatus:      { type: DataTypes.STRING, allowNull: true },
    reason:              { type: DataTypes.TEXT, allowNull: false },
    evidence:            { type: DataTypes.TEXT, allowNull: false },
    proofUrl:            { type: DataTypes.STRING, allowNull: true },
    status: {
      type: DataTypes.ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'),
      allowNull: false,
      defaultValue: 'PENDING',
    },
    reviewedBy: { type: DataTypes.INTEGER, allowNull: true },
    reviewedAt: { type: DataTypes.DATE, allowNull: true },
    reviewNote: { type: DataTypes.TEXT, allowNull: true },
    companyId:  { type: DataTypes.INTEGER, allowNull: true },
  }, {
    sequelize,
    modelName: 'AttendanceCorrectionRequest',
  });
  return AttendanceCorrectionRequest;
};
