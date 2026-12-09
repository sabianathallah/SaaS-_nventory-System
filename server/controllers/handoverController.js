'use strict';
const { Op } = require('sequelize');
const { Handover, Handover_Item, User, sequelize } = require('../models');
const { companyFilter, companyId } = require('../helpers/tenancy');
const { destroyHandoverAttachment } = require('../helpers/cloudinary');

const ITEM_ORDER = [['scannedAt', 'ASC'], ['id', 'ASC']];

const HANDOVER_INCLUDE = [
  { model: User, as: 'User',    attributes: ['id', 'name'] },
  { model: User, as: 'updater', attributes: ['id', 'name'] },
  { model: User, as: 'closer',  attributes: ['id', 'name'] },
  { model: Handover_Item, order: ITEM_ORDER },
];

async function findHandover(id, req) {
  const h = await Handover.findOne({
    where: { id, ...companyFilter(req) },
    include: HANDOVER_INCLUDE,
    order: [[Handover_Item, 'scannedAt', 'ASC'], [Handover_Item, 'id', 'ASC']],
  });
  if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
  return h;
}

class HandoverController {
  static async list(req, res, next) {
    try {
      const page  = Math.max(1, parseInt(req.query.page)  || 1);
      const limit = Math.min(50, parseInt(req.query.limit) || 20);
      const offset = (page - 1) * limit;

      const where = { ...companyFilter(req) };
      if (req.query.status) where.status = req.query.status;

      const { count, rows } = await Handover.findAndCountAll({
        where,
        include: [
          { model: User, as: 'User', attributes: ['id', 'name'] },
          { model: Handover_Item, attributes: ['id'] },
        ],
        order: [['date', 'DESC'], ['id', 'DESC']],
        limit,
        offset,
        distinct: true,
      });

      res.json({
        rows: rows.map(h => ({
          ...h.toJSON(),
          totalResi: h.Handover_Items?.length ?? 0,
        })),
        count,
        totalPages: Math.ceil(count / limit),
        page,
      });
    } catch (err) { next(err); }
  }

  static async get(req, res, next) {
    try {
      const h = await findHandover(req.params.id, req);
      res.json(h);
    } catch (err) { next(err); }
  }

  static async create(req, res, next) {
    try {
      const { ekspedisi, date, note } = req.body;
      if (!ekspedisi?.trim()) throw { name: 'ValidationError', message: 'Ekspedisi wajib diisi' };
      if (!date) throw { name: 'ValidationError', message: 'Tanggal wajib diisi' };

      const h = await Handover.create({
        ekspedisi: ekspedisi.trim(),
        date,
        note: note?.trim() || null,
        createdBy: req.user.id,
        companyId: companyId(req),
      });
      const full = await findHandover(h.id, req);
      res.status(201).json(full);
    } catch (err) { next(err); }
  }

  static async update(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };

      const { ekspedisi, date, note } = req.body;
      if (ekspedisi !== undefined) h.ekspedisi = ekspedisi.trim();
      if (date      !== undefined) h.date      = date;
      if (note      !== undefined) h.note      = note?.trim() || null;
      h.updatedBy = req.user.id;
      await h.save();

      const full = await findHandover(h.id, req);
      res.json(full);
    } catch (err) { next(err); }
  }

  static async destroy(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
      await h.destroy();
      res.json({ message: 'Handover dihapus' });
    } catch (err) { next(err); }
  }

  static async closeSession(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
      h.status    = 'CLOSED';
      h.closedBy  = req.user.id;
      h.updatedBy = req.user.id;
      await h.save();
      const full = await findHandover(h.id, req);
      res.json(full);
    } catch (err) { next(err); }
  }

  static async reopenSession(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
      h.status = 'OPEN';
      await h.save();
      const full = await findHandover(h.id, req);
      res.json(full);
    } catch (err) { next(err); }
  }

  static async addResi(req, res, next) {
    try {
      const { resi } = req.body;
      if (!resi?.trim()) throw { name: 'ValidationError', message: 'Nomor resi wajib diisi' };
      const resiClean = resi.trim().toUpperCase();

      // Kunci baris handover (FOR UPDATE) supaya scan beruntun/bersamaan untuk
      // handover yang sama diproses antre — tanpa ini dua request bisa sama-sama
      // lolos cek duplikat lalu dua-duanya insert (resi dobel).
      const item = await sequelize.transaction(async (t) => {
        const h = await Handover.findOne({
          where: { id: req.params.id, ...companyFilter(req) },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
        if (h.status === 'CLOSED') throw { name: 'ValidationError', message: 'Sesi handover sudah ditutup, tidak bisa menambah resi' };

        const existing = await Handover_Item.findOne({
          where: { HandoverId: h.id, resi: resiClean },
          transaction: t,
        });
        if (existing) throw { name: 'ValidationError', message: `Resi ${resiClean} sudah ada dalam dokumen ini` };

        const created = await Handover_Item.create({
          HandoverId: h.id,
          resi: resiClean,
          scannedAt: new Date(),
          companyId: companyId(req),
        }, { transaction: t });
        await h.update({ updatedBy: req.user.id }, { transaction: t });
        return created;
      });

      // Peringatan (tidak memblokir): resi yang sama sudah pernah diserahkan di HO lain.
      const other = await Handover_Item.findOne({
        where: { resi: resiClean, HandoverId: { [Op.ne]: item.HandoverId } },
        include: [{ model: Handover, attributes: ['id', 'date', 'ekspedisi'], where: companyFilter(req) }],
        order: [['scannedAt', 'DESC']],
      });
      const warning = other
        ? `Resi ${resiClean} juga sudah ada di HO #${other.Handover.id} (${other.Handover.ekspedisi}, ${other.Handover.date})`
        : null;
      res.status(201).json({ ...item.toJSON(), warning });
    } catch (err) { next(err); }
  }

  static async removeResi(req, res, next) {
    try {
      const handover = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!handover) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };
      const item = await Handover_Item.findOne({
        where: { id: req.params.itemId, HandoverId: req.params.id },
      });
      if (!item) throw { name: 'NotFound', message: 'Item tidak ditemukan' };
      await item.destroy();
      res.json({ message: 'Resi dihapus' });
    } catch (err) { next(err); }
  }

  static async setAttachmentUrl(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };

      const { url } = req.body;
      if (!url?.trim()) throw { name: 'ValidationError', message: 'URL lampiran wajib diisi' };

      // Clean up old Cloudinary file if any
      if (h.attachment_url) await destroyHandoverAttachment(h.attachment_url);

      h.attachment_url = url.trim();
      await h.save();

      const full = await findHandover(h.id, req);
      res.json(full);
    } catch (err) { next(err); }
  }

  static async deleteAttachment(req, res, next) {
    try {
      const h = await Handover.findOne({ where: { id: req.params.id, ...companyFilter(req) } });
      if (!h) throw { name: 'NotFound', message: 'Handover tidak ditemukan' };

      if (h.attachment_url) await destroyHandoverAttachment(h.attachment_url);
      h.attachment_url = null;
      await h.save();

      const full = await findHandover(h.id, req);
      res.json(full);
    } catch (err) { next(err); }
  }
}

module.exports = HandoverController;
