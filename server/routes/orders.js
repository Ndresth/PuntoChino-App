const express = require('express');
const rateLimit = require('express-rate-limit');
const Order = require('../models/OrderModel');
const { METODOS_PAGO, validarPagos, pagosDe } = require('../lib/pagos');
const Product = require('../models/ProductModel');
const { TAMANOS } = require('../models/ProductModel');
const Counter = require('../models/CounterModel');
const { requireAuth, optionalAuth, ROLES, STAFF } = require('../middleware/auth');
const { cleanText, isObjectId, HttpError } = require('../lib/util');
const { esquemas, validar } = require('../lib/esquemas');
const events = require('../lib/events');
const { buildDesechables, CATEGORIA_BEBIDAS, DESECHABLES } = require('../lib/desechables');
const { diaBogota, parseHoraProgramada, sumarDias, TZ } = require('../lib/fechas');
const horario = require('../lib/horario');
const diasCerrados = require('../lib/diasCerrados');
const { categoriasSoloPos } = require('../lib/restaurante');
const { validarValorDomicilio, tarifaGuardada, aprenderTarifa, DOMICILIO_MINIMO } = require('../lib/domicilios');

const router = express.Router();

const ACTIVOS = ['Pendiente', 'Preparando', 'Listo'];
const CAJA = [ROLES.ADMIN, ROLES.CAJERO];
const PUEDEN_VENDER = [ROLES.ADMIN, ROLES.CAJERO, ROLES.MESERA];
const METODOS_WEB = ['Efectivo', 'Nequi'];
const TIPOS_WEB = ['Domicilio', 'Llevar']; // Llevar desde la web = "Recoger en el local"

// Pedidos web anónimos: máximo 8 cada 10 minutos por IP
const publicOrderLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 8,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => Boolean(req.user) || process.env.NODE_ENV === 'test',
    message: { message: 'Demasiados pedidos seguidos. Intente de nuevo en unos minutos.' }
});

/**
 * Construye los ítems con los precios REALES de la base de datos.
 * El cliente sólo dice qué producto, tamaño y cantidad; nunca el precio.
 */
const buildItems = async (rawItems, { esStaff = false } = {}) => {
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, 'El pedido está vacío');
    if (rawItems.length > 60) throw new HttpError(400, 'Demasiados ítems en un pedido');

    const ids = [...new Set(rawItems.map(i => Number(i.productoId)))];
    const productos = await Product.find({ id: { $in: ids } }).lean();
    const byId = new Map(productos.map(p => [p.id, p]));

    let total = 0;
    let tieneBebida = false;
    const items = rawItems.map(raw => {
        const p = byId.get(Number(raw.productoId));
        if (!p) throw new HttpError(400, 'Uno de los productos ya no existe. Actualice el menú.');
        if (p.disponible === false) throw new HttpError(409, `"${p.nombre}" está agotado`);
        if (!esStaff && categoriasSoloPos.includes(p.categoria)) throw new HttpError(400, `"${p.nombre}" no está disponible en la web`);

        const tamaño = String(raw.tamaño || '').toLowerCase();
        const precio = TAMANOS.includes(tamaño) ? p.precios?.[tamaño] : 0;
        if (!precio || precio <= 0) throw new HttpError(400, `Tamaño inválido para "${p.nombre}"`);

        const cantidad = Number(raw.cantidad);
        if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 99) throw new HttpError(400, 'Cantidad inválida');

        total += precio * cantidad;
        if (p.categoria === CATEGORIA_BEBIDAS) tieneBebida = true;
        return { productoId: p.id, nombre: p.nombre, cantidad, precio, tamaño, nota: cleanText(raw.nota, 200) };
    });
    return { items, total, tieneBebida };
};

const fmtHora = (d) => d.toLocaleTimeString('es-CO', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const fmtDia = (d) => d.toLocaleDateString('es-CO', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });

/** Los pedidos web sólo se aceptan en horario de atención (o programados dentro del horario de hoy). */
const validarHorarioWeb = async (horaProgramada, ahora = new Date()) => {
    const { abierto, hoy, proxima } = horario.estado(ahora, await diasCerrados.obtener());
    if (hoy.cerrado) throw new HttpError(409, `Hoy no estamos recibiendo pedidos (${hoy.cerrado}). Abrimos el ${fmtDia(proxima.abre)} a las ${fmtHora(proxima.abre)}`);
    const rango = `${fmtHora(hoy.abre)} y ${fmtHora(hoy.cierra)}`;
    if (horaProgramada) {
        if (horaProgramada < hoy.abre || horaProgramada > hoy.cierra) throw new HttpError(400, `Solo se pueden programar pedidos entre ${rango}`);
        return;
    }
    if (!abierto) {
        const dia = proxima.dia === hoy.dia ? 'hoy' : proxima.dia === sumarDias(hoy.dia, 1) ? 'mañana' : `el ${fmtDia(proxima.abre)}`;
        throw new HttpError(409, `Estamos cerrados. Abrimos ${dia} a las ${fmtHora(proxima.abre)}`);
    }
};

// --- CREAR ORDEN (POS o Web) ---
router.post('/', optionalAuth, publicOrderLimiter, validar(esquemas.orden), async (req, res) => {
    const body = req.body || {};
    const esStaff = req.user && PUEDEN_VENDER.includes(req.user.role);
    // La web pública sólo puede crear domicilios o pedidos para recoger
    const tipo = esStaff ? body.tipo : (TIPOS_WEB.includes(body.tipo) ? body.tipo : 'Domicilio');
    if (!['Mesa', 'Llevar', 'Domicilio'].includes(tipo)) throw new HttpError(400, 'Tipo de pedido inválido');

    const c = body.cliente || {};
    const metodoPago = (esStaff ? METODOS_PAGO : METODOS_WEB).includes(c.metodoPago) ? c.metodoPago : 'Efectivo';
    let numeroMesa = null;
    let cliente;

    if (tipo === 'Mesa') {
        numeroMesa = cleanText(String(body.numeroMesa ?? ''), 3);
        if (!/^\d{1,3}$/.test(numeroMesa) || Number(numeroMesa) < 1) throw new HttpError(400, 'Número de mesa inválido');
        cliente = { nombre: `Mesa ${numeroMesa}`, telefono: '', direccion: 'Local', metodoPago };
    } else if (tipo === 'Llevar') {
        cliente = { nombre: cleanText(c.nombre, 60) || 'Para llevar', telefono: cleanText(c.telefono, 20).replace(/[^\d+ ]/g, ''), direccion: 'Local', metodoPago };
        if (!esStaff) {
            if (!cleanText(c.nombre, 60)) throw new HttpError(400, 'El nombre es obligatorio');
            if (cliente.telefono.replace(/\D/g, '').length < 7) throw new HttpError(400, 'Teléfono inválido');
        }
    } else {
        cliente = {
            nombre: cleanText(c.nombre, 60),
            telefono: cleanText(c.telefono, 20).replace(/[^\d+ ]/g, ''),
            direccion: cleanText(c.direccion, 150),
            metodoPago
        };
        if (!cliente.nombre || !cliente.direccion) throw new HttpError(400, 'Nombre y dirección son obligatorios');
        if (cliente.telefono.replace(/\D/g, '').length < 7) throw new HttpError(400, 'Teléfono inválido');
    }

    const horaProgramada = tipo === 'Mesa' ? null : parseHoraProgramada(body.horaProgramada);
    if (!esStaff) await validarHorarioWeb(horaProgramada);

    const { items: productos, total: totalProductos, tieneBebida } = await buildItems(body.items, { esStaff });
    const extras = buildDesechables(body.desechables, HttpError, { tieneBebida });
    const items = [...productos, ...extras];

    // Domicilio: el POS lo escribe; si no viene (o es pedido web) se usa lo cobrado antes a esa dirección.
    // Sin valor conocido queda pendiente y caja lo pone en Órdenes.
    let valorDomicilio;
    if (tipo === 'Domicilio') {
        const escrito = esStaff && body.valorDomicilio !== undefined;
        valorDomicilio = escrito ? validarValorDomicilio(body.valorDomicilio, HttpError) : (await tarifaGuardada(cliente.direccion)) ?? undefined;
        if (escrito) await aprenderTarifa(cliente.direccion, valorDomicilio);
    }
    const total = totalProductos + extras.reduce((a, i) => a + i.precio * i.cantidad, 0) + (valorDomicilio || 0);

    // Pago dividido (solo POS): las partes deben sumar el total calculado aquí
    const pagos = esStaff && body.pagos ? validarPagos(body.pagos, total) : null;
    if (pagos) cliente.metodoPago = 'Mixto';

    const numero = await Counter.next('orden');
    // Consecutivo propio de domicilios: arranca en 1 cada día (un contador por fecha de Colombia)
    const numeroDomicilio = tipo === 'Domicilio' ? await Counter.next(`domicilio-${diaBogota()}`) : undefined;
    const orden = await Order.create({
        tipo, numeroMesa, cliente, items, total, numero, numeroDomicilio, horaProgramada, ...(pagos ? { pagos } : {}),
        ...(valorDomicilio ? { valorDomicilio } : {}),
        origen: esStaff ? 'POS' : 'Web',
        usuario: esStaff ? req.user.nombre || req.user.role : 'Web'
    });

    events.publish('orden:nueva', orden);
    res.status(201).json(orden);
});

// --- ÓRDENES ACTIVAS (cocina / POS para ver mesas ocupadas) ---
router.get('/', requireAuth(...STAFF), async (req, res) => {
    const ordenes = await Order.find({ estado: { $in: ACTIVOS }, cierre_id: null }).sort({ fecha: 1 }).lean();
    res.json(ordenes);
});

// --- TODAS LAS ÓRDENES DEL TURNO (caja) ---
router.get('/turno', requireAuth(...CAJA), async (req, res) => {
    const ordenes = await Order.find({ cierre_id: null }).sort({ fecha: -1 }).limit(500).lean();
    res.json(ordenes);
});

// --- VALOR DEL DOMICILIO GUARDADO PARA UNA DIRECCIÓN (POS: se llena solo al escribir la dirección) ---
router.get('/domicilio/tarifa', requireAuth(...PUEDEN_VENDER), async (req, res) => {
    const direccion = cleanText(String(req.query.direccion || ''), 150);
    res.json({ valor: direccion ? await tarifaGuardada(direccion) : null, minimo: DOMICILIO_MINIMO });
});

// --- PONER O CORREGIR EL VALOR DEL DOMICILIO (caja, en Órdenes) ---
// Se suma al total y queda guardado para la próxima vez que pidan a esa dirección.
router.patch('/:id/domicilio', requireAuth(...CAJA), validar(esquemas.domicilio), async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, 'ID inválido');
    const valor = validarValorDomicilio(req.body.valor, HttpError);
    const actual = await Order.findOne({ _id: req.params.id, cierre_id: null }).lean();
    if (!actual) throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');
    if (actual.tipo !== 'Domicilio') throw new HttpError(400, 'La orden no es un domicilio');
    if (actual.estado === 'Cancelado') throw new HttpError(409, 'La orden está anulada');

    const set = { valorDomicilio: valor, total: actual.total - (actual.valorDomicilio || 0) + valor };
    const cambios = { $set: set };
    // Igual que en las adiciones: un pago dividido ya no cuadra, queda el método de mayor valor
    let pagoReiniciado = false;
    if (actual.pagos?.length && set.total !== actual.total) {
        set['cliente.metodoPago'] = pagosDe(actual).sort((a, b) => b.monto - a.monto)[0].metodo;
        cambios.$unset = { pagos: 1 };
        pagoReiniciado = true;
    }

    const orden = await Order.findOneAndUpdate(
        { _id: actual._id, cierre_id: null, total: actual.total, estado: { $ne: 'Cancelado' } },
        cambios,
        { returnDocument: 'after' }
    );
    if (!orden) throw new HttpError(409, 'La orden cambió mientras se guardaba. Intente de nuevo.');
    await aprenderTarifa(actual.cliente?.direccion, valor);

    events.publish('orden:actualizada', orden);
    res.json({ orden, pagoReiniciado });
});

// --- ADICIONAR PRODUCTOS A UNA ORDEN YA ENVIADA (POS) ---
// La orden vuelve a cocina si ya estaba Lista o Entregada; los ítems nuevos quedan marcados (agregadoEn).
router.post('/:id/items', requireAuth(...PUEDEN_VENDER), validar(esquemas.adicion), async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, 'ID inválido');
    const actual = await Order.findOne({ _id: req.params.id, cierre_id: null }).lean();
    if (!actual) throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');
    if (actual.estado === 'Cancelado') throw new HttpError(409, 'La orden está anulada');

    const { items: nuevos, total: totalNuevos, tieneBebida } = await buildItems(req.body?.items, { esStaff: true });
    // Vasos: valen si la orden ya tenía una bebida o si viene una en la adición
    const idsPrevios = actual.items.filter(i => !i.extra && i.productoId != null).map(i => i.productoId);
    const hayBebida = tieneBebida || Boolean(idsPrevios.length && await Product.exists({ id: { $in: idsPrevios }, categoria: CATEGORIA_BEBIDAS }));
    const extras = buildDesechables(req.body?.desechables, HttpError, { tieneBebida: hayBebida });
    const ahora = new Date();
    const agregados = [...nuevos, ...extras].map(i => ({ ...i, agregadoEn: ahora }));
    const suma = totalNuevos + extras.reduce((a, i) => a + i.precio * i.cantidad, 0);

    const set = {
        total: actual.total + suma,
        estado: ['Listo', 'Completado'].includes(actual.estado) ? 'Pendiente' : actual.estado
    };
    const cambios = { $push: { items: { $each: agregados } }, $set: set };
    // Un pago dividido ya no cuadra con el nuevo total: queda el método de mayor valor y caja lo ajusta
    let pagoReiniciado = false;
    if (actual.pagos?.length) {
        const mayor = pagosDe(actual).sort((a, b) => b.monto - a.monto)[0];
        set['cliente.metodoPago'] = mayor.metodo;
        cambios.$unset = { pagos: 1 };
        pagoReiniciado = true;
    }

    // Filtro por total: si otra persona adicionó al mismo tiempo, no se pisan los cambios
    const orden = await Order.findOneAndUpdate(
        { _id: actual._id, cierre_id: null, total: actual.total, estado: { $ne: 'Cancelado' } },
        cambios,
        { returnDocument: 'after' }
    );
    if (!orden) throw new HttpError(409, 'La orden cambió mientras se adicionaba. Intente de nuevo.');

    events.publish('orden:agregado', { orden, agregados, por: req.user.nombre || req.user.role });
    res.json({ orden, agregados, pagoReiniciado });
});

// Porción como sale en la comanda: "1/2", "2 x 1/2", "3" (igual que cantidadConTamano en el cliente)
const FRACCION = { familiar: '1', mediano: '1/2', personal: '1/4' };
const porcion = (i) => {
    const f = !i.extra && FRACCION[i.tamaño];
    if (!f) return String(i.cantidad);
    return i.cantidad > 1 ? `${i.cantidad} x ${f}` : f;
};

// --- EDITAR UNA ORDEN (caja): cambiar producto, tamaño o cantidad, o quitar productos ---
// Body: { items: [{ id, cantidad, tamaño?, productoId? }] } solo con lo que cambia; cantidad 0 = quitar.
// productoId: cambiar por otro producto (p. ej. Súper Especial -> Especial), conservando la nota.
// Precios desde la BD. Si cocina tiene que preparar algo distinto, la orden vuelve a la fila.
router.patch('/:id/items', requireAuth(...CAJA), validar(esquemas.edicion), async (req, res) => {
    if (!isObjectId(req.params.id)) throw new HttpError(400, 'ID inválido');
    const actual = await Order.findOne({ _id: req.params.id, cierre_id: null }).lean();
    if (!actual) throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');
    if (actual.estado === 'Cancelado') throw new HttpError(409, 'La orden está anulada');

    const pedidos = new Map(req.body.items.map(c => [String(c.id), c]));
    if (!pedidos.size) throw new HttpError(400, 'No hay cambios');
    const ids = [...new Set(actual.items.filter(i => !i.extra && pedidos.has(String(i._id)))
        .flatMap(i => [i.productoId, pedidos.get(String(i._id)).productoId]).filter(v => v != null).map(Number))];
    const productos = ids.length ? await Product.find({ id: { $in: ids } }).lean() : [];
    const porId = new Map(productos.map(p => [p.id, p]));

    const ahora = new Date();
    const detalle = [];
    let reCocinar = false;
    const items = [];
    for (const i of actual.items) {
        const c = pedidos.get(String(i._id));
        if (!c) { items.push(i); continue; }
        pedidos.delete(String(i._id));

        const cantidad = Number(c.cantidad);
        if (!Number.isInteger(cantidad) || cantidad < 0 || cantidad > 99) throw new HttpError(400, 'Cantidad inválida');
        if (cantidad === 0) { detalle.push(`Quitado: ${porcion(i)} ${i.nombre}`); continue; }

        let { tamaño, precio, productoId, nombre } = i;
        const otroProducto = !i.extra && c.productoId != null && Number(c.productoId) !== i.productoId;
        if (otroProducto || (!i.extra && c.tamaño && c.tamaño !== i.tamaño)) {
            const p = porId.get(otroProducto ? Number(c.productoId) : i.productoId);
            if (!p) throw new HttpError(400, 'Ese producto ya no existe. Actualice el menú.');
            if (otroProducto && p.disponible === false) throw new HttpError(409, `"${p.nombre}" está agotado`);
            const t = c.tamaño || i.tamaño;
            const nuevo = TAMANOS.includes(t) ? p.precios?.[t] : 0;
            if (!nuevo || nuevo <= 0) throw new HttpError(400, `Tamaño inválido para "${p.nombre}"`);
            tamaño = t;
            precio = nuevo;
            productoId = p.id;
            nombre = p.nombre;
        }
        if (i.extra) {
            const d = Object.values(DESECHABLES).find(x => x.nombre === i.nombre);
            if (d && cantidad > d.max) throw new HttpError(400, `Máximo ${d.max} de ${i.nombre}`);
        }
        if (cantidad === i.cantidad && tamaño === i.tamaño && productoId === i.productoId) { items.push(i); continue; }

        const nuevo = { ...i, productoId, nombre, cantidad, tamaño, precio, modificadoEn: ahora };
        detalle.push(productoId !== i.productoId
            ? `${porcion(i)} ${i.nombre} → ${porcion(nuevo)} ${nombre}`
            : `${i.nombre}: ${porcion(i)} → ${porcion(nuevo)}`);
        if (!i.extra && (productoId !== i.productoId || tamaño !== i.tamaño || cantidad > i.cantidad)) reCocinar = true;
        items.push(nuevo);
    }
    if (pedidos.size) throw new HttpError(409, 'La orden cambió mientras se editaba. Recargue e intente de nuevo.');
    if (!detalle.length) throw new HttpError(400, 'No hay cambios');
    if (!items.some(i => !i.extra)) throw new HttpError(400, 'La orden quedaría sin productos. Si ya no la quieren, anúlela.');

    const total = items.reduce((a, i) => a + i.precio * i.cantidad, 0) + (actual.valorDomicilio || 0);
    const por = req.user.nombre || req.user.role;
    const set = {
        items,
        total,
        estado: reCocinar && ['Listo', 'Completado'].includes(actual.estado) ? 'Pendiente' : actual.estado
    };
    const cambios = { $set: set, $push: { cambios: { en: ahora, por, detalle } } };
    // Igual que en las adiciones: un pago dividido ya no cuadra, queda el método de mayor valor
    let pagoReiniciado = false;
    if (actual.pagos?.length && total !== actual.total) {
        set['cliente.metodoPago'] = pagosDe(actual).sort((a, b) => b.monto - a.monto)[0].metodo;
        cambios.$unset = { pagos: 1 };
        pagoReiniciado = true;
    }

    // Filtro por total y cantidad de ítems: si alguien adicionó o editó al mismo tiempo, no se pisan
    const orden = await Order.findOneAndUpdate(
        { _id: actual._id, cierre_id: null, total: actual.total, estado: { $ne: 'Cancelado' }, items: { $size: actual.items.length } },
        cambios,
        { returnDocument: 'after' }
    );
    if (!orden) throw new HttpError(409, 'La orden cambió mientras se editaba. Recargue e intente de nuevo.');

    events.publish('orden:cambiada', { orden, detalle, por });
    res.json({ orden, detalle, pagoReiniciado });
});

// --- CAMBIO DE ESTADO (flujo de cocina) ---
router.patch('/:id/estado', requireAuth(...STAFF), validar(esquemas.estado), async (req, res) => {
    const { estado } = req.body || {};
    if (!isObjectId(req.params.id)) throw new HttpError(400, 'ID inválido');
    if (![...ACTIVOS, 'Completado', 'Cancelado'].includes(estado)) throw new HttpError(400, 'Estado inválido');
    if (estado === 'Cancelado' && !CAJA.includes(req.user.role)) throw new HttpError(403, 'Sólo caja puede anular órdenes');

    const cambios = estado === 'Cancelado'
        ? { estado, anuladoPor: req.user.nombre || req.user.role, anuladoEn: new Date() }
        : { estado, anuladoPor: null, anuladoEn: null };
    // Una orden anulada solo la puede tocar caja: cocina o mesera no pueden revivirla (volvería a sumar en ventas)
    const esCaja = CAJA.includes(req.user.role);
    const orden = await Order.findOneAndUpdate(
        { _id: req.params.id, cierre_id: null, ...(esCaja ? {} : { estado: { $ne: 'Cancelado' } }) },
        cambios,
        { returnDocument: 'after' }
    );
    if (!orden) {
        if (!esCaja && await Order.exists({ _id: req.params.id, cierre_id: null, estado: 'Cancelado' })) {
            throw new HttpError(403, 'La orden está anulada. Sólo caja puede reactivarla.');
        }
        throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');
    }

    events.publish('orden:actualizada', orden);
    res.json(orden);
});

// --- CORREGIR MÉTODO DE PAGO (caja): un método o pago dividido { pagos: [{ metodo, monto }] } ---
router.patch('/:id/pago', requireAuth(...CAJA), validar(esquemas.pago), async (req, res) => {
    const { metodoPago, pagos: rawPagos } = req.body || {};
    if (!isObjectId(req.params.id)) throw new HttpError(400, 'ID inválido');

    let cambios;
    if (rawPagos !== undefined) {
        const actual = await Order.findOne({ _id: req.params.id, cierre_id: null }).select('total').lean();
        if (!actual) throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');
        const pagos = validarPagos(rawPagos, actual.total);
        cambios = pagos
            ? { $set: { pagos, 'cliente.metodoPago': 'Mixto' } }
            : { $set: { 'cliente.metodoPago': rawPagos[0].metodo }, $unset: { pagos: 1 } };
    } else {
        if (!METODOS_PAGO.includes(metodoPago)) throw new HttpError(400, 'Método de pago inválido');
        cambios = { $set: { 'cliente.metodoPago': metodoPago }, $unset: { pagos: 1 } };
    }

    const orden = await Order.findOneAndUpdate(
        { _id: req.params.id, cierre_id: null },
        cambios,
        { returnDocument: 'after' }
    );
    if (!orden) throw new HttpError(404, 'Orden no encontrada o ya cerrada en caja');

    events.publish('orden:actualizada', orden);
    res.json(orden);
});

module.exports = router;
