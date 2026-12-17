// Temporary accounts and cleanup for deploy/live-check.sh.
// Runs INSIDE the backend container (it has Prisma and bcrypt):
//   node - setup <tag>      -> prints {"adminEmail",...} as JSON
//   node - cleanup <since>  -> removes everything the live check created
// Everything it touches is marked: emails "live-check-*@example.com",
// product slugs "live-test-*", names starting with "LIVE TEST".
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcrypt");
const crypto = require("crypto");

const prisma = new PrismaClient();
const [, , action, arg] = process.argv;

async function setup(tag) {
  const role = await prisma.role.findUnique({ where: { name: "full_admin" } });
  if (!role) throw new Error("full_admin role not found");
  const out = { tag };
  for (const kind of ["admin", "customer"]) {
    const email = `live-check-${kind}-${tag}@example.com`;
    const password = `Lc-${crypto.randomBytes(18).toString("base64url")}9a`;
    await prisma.user.create({
      data: {
        email,
        fullName: `LIVE TEST ${kind}`,
        passwordHash: await bcrypt.hash(password, 10),
        role: kind === "admin" ? "ADMIN" : "CUSTOMER",
        ...(kind === "admin" ? { roleId: role.id } : {}),
      },
    });
    out[`${kind}Email`] = email;
    out[`${kind}Password`] = password;
  }
  process.stdout.write(JSON.stringify(out));
}

async function cleanup(since) {
  const from = new Date(Number(since) || 0);
  const users = await prisma.user.findMany({
    where: { email: { startsWith: "live-check-", endsWith: "@example.com" } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);
  const products = await prisma.product.findMany({
    where: { slug: { startsWith: "live-test-" } },
    select: { id: true },
  });
  const productIds = products.map((p) => p.id);
  const orders = await prisma.order.findMany({
    where: {
      OR: [
        { customerName: { startsWith: "LIVE TEST" } },
        { items: { some: { productVariant: { productId: { in: productIds } } } } },
        ...(userIds.length ? [{ userId: { in: userIds } }] : []),
      ],
    },
    select: { id: true, orderNumber: true },
  });
  const orderIds = orders.map((o) => o.id);
  const marks = ["LIVE TEST", "live-test-", "live-check-", ...orders.map((o) => o.orderNumber).filter(Boolean)];

  const done = {};
  done.notifications = (
    await prisma.adminNotification.deleteMany({
      where: {
        createdAt: { gte: from },
        OR: marks.flatMap((m) => [{ title: { contains: m } }, { body: { contains: m } }, { url: { contains: m } }]),
      },
    })
  ).count;
  done.orderItems = (await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } })).count;
  done.orders = (await prisma.order.deleteMany({ where: { id: { in: orderIds } } })).count;
  done.products = (await prisma.product.deleteMany({ where: { id: { in: productIds } } })).count;
  done.auditLogs = (
    await prisma.auditLog.deleteMany({
      where: {
        OR: [
          ...(userIds.length ? [{ userId: { in: userIds } }] : []),
          { entityId: { in: [...productIds, ...orderIds] } },
        ],
      },
    })
  ).count;
  done.users = (await prisma.user.deleteMany({ where: { id: { in: userIds } } })).count;
  done.zones = (await prisma.shippingZone.deleteMany({ where: { cityLabel: { startsWith: "LIVE TEST" } } })).count;
  done.notes = (await prisma.internalNote.deleteMany({ where: { content: { contains: "LIVE TEST" } } })).count;

  const left =
    (await prisma.user.count({ where: { email: { startsWith: "live-check-", endsWith: "@example.com" } } })) +
    (await prisma.product.count({ where: { slug: { startsWith: "live-test-" } } })) +
    (await prisma.order.count({ where: { customerName: { startsWith: "LIVE TEST" } } })) +
    (await prisma.shippingZone.count({ where: { cityLabel: { startsWith: "LIVE TEST" } } }));
  process.stdout.write(
    `removed: ${done.orders} orders, ${done.products} products, ${done.users} test accounts, ` +
      `${done.notifications} notifications, ${done.auditLogs} log lines, ${done.zones} test cities. left behind: ${left}\n`,
  );
  if (left) process.exitCode = 1;
}

/** Store open/closed switch: "get" prints on/off, "on"/"off" sets it. */
async function maintenance(value) {
  const row = await prisma.siteSettings.findUnique({ where: { id: "default" } });
  if (value === "get") {
    process.stdout.write(row?.isMaintenanceMode ? "on" : "off");
    return;
  }
  const on = value === "on";
  await prisma.siteSettings.upsert({
    where: { id: "default" },
    update: { isMaintenanceMode: on },
    create: { id: "default", isMaintenanceMode: on },
  });
  if (prisma.systemSettings) {
    await prisma.systemSettings.upsert({
      where: { id: "default" },
      update: { maintenanceMode: on },
      create: { id: "default", maintenanceMode: on },
    });
  }
  process.stdout.write(`store ${on ? "closed (maintenance on)" : "open"}\n`);
}

/**
 * Last-piece race: a test product with ONE piece in stock, then 20 shoppers order it at
 * the same moment (straight to the backend inside the server). Exactly one order may win
 * and the stock must end at 0, never below. Everything it makes is "LIVE TEST" and is
 * removed by cleanup.
 */
async function race(tag) {
  const category = await prisma.category.findFirst({ select: { id: true } });
  if (!category) throw new Error("no category to put the test product in");
  const zone = await prisma.shippingZone.create({
    data: { cityLabel: `LIVE TEST race ${tag}`, price: 50, estimatedDays: 2, isActive: true },
  });
  const product = await prisma.product.create({
    data: {
      name: `LIVE TEST race ${tag}`,
      slug: `live-test-race-${tag}`,
      price: 250,
      categoryId: category.id,
      variants: { create: [{ sku: `LIVE-TEST-RACE-${tag}`, size: "M", price: 250, stock: 1 }] },
    },
    include: { variants: true },
  });
  const variantId = product.variants[0].id;
  const shoppers = 20;
  const one = (i) =>
    fetch("http://127.0.0.1:3000/api/v1/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{ productVariantId: variantId, quantity: 1 }],
        customerName: `LIVE TEST race ${i}`,
        shippingAddress: "LIVE TEST address — will be deleted",
        shippingCity: zone.cityLabel,
        shippingPhone: `0100000${String(1000 + i)}`,
        paymentMethod: "COD",
      }),
    })
      .then((r) => r.status)
      .catch(() => 0);
  const codes = await Promise.all(Array.from({ length: shoppers }, (_, i) => one(i)));
  const won = codes.filter((c) => c === 201 || c === 200).length;
  const stock = (await prisma.productVariant.findUnique({ where: { id: variantId } })).stock;
  const tally = codes.reduce((m, c) => ((m[c] = (m[c] || 0) + 1), m), {});
  process.stdout.write(
    `   ${shoppers} shoppers, 1 piece: ${won} order(s) placed, stock left ${stock}, answers ${JSON.stringify(tally)}\n`,
  );
  if (won === 1 && stock === 0) {
    process.stdout.write("✅ the last piece was sold exactly once\n");
  } else {
    process.stdout.write("❌ the last piece was not handled correctly\n");
    process.exitCode = 1;
  }
}

(async () => {
  if (action === "race") await race(arg || Date.now().toString(36));
  else if (action === "maintenance") await maintenance(arg);
  else if (action === "setup") await setup(arg || Date.now().toString(36));
  else if (action === "cleanup") await cleanup(arg);
  else throw new Error("usage: setup <tag> | cleanup <since-ms> | maintenance get|on|off | race <tag>");
})()
  .catch((e) => {
    console.error(`db helper failed: ${e.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
