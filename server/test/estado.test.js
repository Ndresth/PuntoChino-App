const test = require('node:test');
const assert = require('node:assert/strict');
const { crearApp, servir, token } = require('./helpers');
const Order = require('../models/OrderModel');

// BD simulada: una sola orden, que puede estar anulada
let orden = null;
Order.findOneAndUpdate = async (filtro, cambios) => {
    if (filtro.estado?.$ne && orden.estado === filtro.estado.$ne) return null;
    orden = { ...orden, ...cambios };
    return orden;
};
Order.exists = async (filtro) => orden.estado === filtro.estado;

test('cambio de estado y órdenes anuladas', async (t) => {
    const api = await servir(crearApp({ '/api/orders': require('../routes/orders') }));
    t.after(api.cerrar);
    const id = '507f1f77bcf86cd799439011';
    const mesera = token({ role: 'mesera', nombre: 'Luz' });
    const cocina = token({ role: 'cocina', nombre: 'Cocina' });
    const cajero = token({ role: 'cajero', nombre: 'Pedro' });
    const cambiar = (estado, tk) => api.patch(`/api/orders/${id}/estado`, { token: tk, body: { estado } });

    await t.test('cocina avanza una orden normal', async () => {
        orden = { _id: id, estado: 'Pendiente' };
        const [st, o] = await cambiar('Preparando', cocina);
        assert.equal(st, 200);
        assert.equal(o.estado, 'Preparando');
    });

    await t.test('solo caja anula', async () => {
        orden = { _id: id, estado: 'Preparando' };
        assert.equal((await cambiar('Cancelado', cocina))[0], 403);
        const [st, o] = await cambiar('Cancelado', cajero);
        assert.equal(st, 200);
        assert.equal(o.anuladoPor, 'Pedro');
    });

    await t.test('cocina y mesera no pueden revivir una orden anulada; caja sí', async () => {
        orden = { _id: id, estado: 'Cancelado', anuladoPor: 'Pedro' };
        const [st, e] = await cambiar('Pendiente', mesera);
        assert.equal(st, 403);
        assert.match(e.message, /anulada/);
        assert.equal((await cambiar('Listo', cocina))[0], 403);
        assert.equal(orden.estado, 'Cancelado');
        const [st2, o] = await cambiar('Pendiente', cajero);
        assert.equal(st2, 200);
        assert.equal(o.anuladoPor, null);
    });
});
