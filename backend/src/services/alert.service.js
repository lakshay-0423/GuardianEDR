const prisma = require('../config/prisma');
const { publish } = require('../websocket/publications');

// This service owns the commit boundary. Transaction callers must publish only after their outer commit.
const createAlert = async (data) => {
  const alert = await prisma.alert.create({ data });
  publish('alert.created', alert.id);
  return alert;
};

module.exports = { createAlert };
