import { Fragment, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { swalBootstrap } from '../../utils/swalConfig';
import { api } from '../../utils/api';
import { cantidadConTamano, hora, money } from '../../utils/format';
import { printOrder } from '../../utils/printReceipt';
import { DOMICILIO_MINIMO, METODOS_PAGO } from '../../config';
import PagoDividido from '../PagoDividido';
import EditarOrden from './EditarOrden';
import { pagosDe, textoPago, partesCompletas, pagoDivididoValido } from '../../utils/pagos';

const DIVIDIR = '__dividir';

/** Filtros rápidos por estado */
const FILTROS = [
  { id: 'todas', label: 'Todas', ok: () => true },
  { id: 'cocina', label: 'En cocina', ok: o => ['Pendiente', 'Preparando'].includes(o.estado) },
  { id: 'listas', label: 'Listas', ok: o => o.estado === 'Listo' },
  { id: 'entregadas', label: 'Entregadas', ok: o => o.estado === 'Completado' },
  { id: 'anuladas', label: 'Anuladas', ok: o => o.estado === 'Cancelado' },
  // Domicilios con su consecutivo propio del día (1, 2, 3…), en ese orden
  { id: 'domicilios', label: 'Domicilios', ok: o => o.tipo === 'Domicilio', icono: 'bi-bicycle' }
];

const ESTADO_BADGE = {
  Pendiente: 'bg-secondary', Preparando: 'bg-primary', Listo: 'bg-success',
  Completado: 'bg-body-tertiary text-body border', Cancelado: 'bg-danger'
};

/** Todas las órdenes del turno: reimprimir, corregir método de pago o anular. */
export default function OrdenesTurno({ ordenes, onChange }) {
  const [q, setQ] = useState('');
  const [filtro, setFiltro] = useState('todas');
  const [abierta, setAbierta] = useState(null);
  const [dividiendo, setDividiendo] = useState(null); // { id, partes }
  const [domicilio, setDomicilio] = useState(null); // { id, valor } mientras caja escribe el valor
  const [editando, setEditando] = useState(null); // id de la orden que se está editando
  const soloDomicilios = filtro === 'domicilios';

  const visibles = useMemo(() => {
    const s = q.trim().toLowerCase();
    const f = FILTROS.find(x => x.id === filtro) || FILTROS[0];
    const lista = ordenes
      .filter(f.ok)
      .filter(o => !s || `${o.numero} ${o.numeroDomicilio ?? ''} ${o.cliente?.nombre} ${o.cliente?.direccion ?? ''} ${o.numeroMesa ?? ''} ${o.tipo}`.toLowerCase().includes(s));
    return filtro === 'domicilios' ? [...lista].sort((a, b) => (a.numeroDomicilio ?? 1e9) - (b.numeroDomicilio ?? 1e9)) : lista;
  }, [ordenes, q, filtro]);

  const entregar = async (o) => {
    try {
      await api(`/api/orders/${o._id}/estado`, { method: 'PATCH', body: { estado: 'Completado' } });
      toast.success(`Orden #${o.numero} entregada`);
      onChange();
    } catch (e) { toast.error(e.message); }
  };

  const cambiarPago = async (o, metodoPago) => {
    try {
      await api(`/api/orders/${o._id}/pago`, { method: 'PATCH', body: { metodoPago } });
      toast.success(`Orden #${o.numero}: ${metodoPago}`);
      onChange();
    } catch (e) { toast.error(e.message); }
  };

  const abrirDivision = (o) => {
    const actuales = pagosDe(o);
    setDividiendo({
      id: o._id,
      partes: actuales.length > 1
        ? actuales.map(p => ({ metodo: p.metodo, monto: String(p.monto) }))
        : [{ metodo: actuales[0].metodo, monto: '' }, { metodo: actuales[0].metodo === 'Nequi' ? 'Efectivo' : 'Nequi', monto: '' }]
    });
  };

  const guardarDivision = async (o) => {
    if (!pagoDivididoValido(dividiendo.partes, o.total)) { toast.error('Cada parte debe ser mayor a 0 y sin métodos repetidos'); return; }
    try {
      await api(`/api/orders/${o._id}/pago`, { method: 'PATCH', body: { pagos: partesCompletas(dividiendo.partes, o.total) } });
      toast.success(`Orden #${o.numero}: pago dividido`);
      setDividiendo(null);
      onChange();
    } catch (e) { toast.error(e.message); }
  };

  const sinValorDom = (o) => o.tipo === 'Domicilio' && !o.valorDomicilio && o.estado !== 'Cancelado';
  const faltanDom = ordenes.filter(sinValorDom).length;

  const guardarDomicilio = async (o) => {
    const valor = Number(domicilio.valor);
    if (!(valor >= DOMICILIO_MINIMO)) { toast.error(`El domicilio debe ser mínimo ${money(DOMICILIO_MINIMO)}`); return; }
    try {
      const r = await api(`/api/orders/${o._id}/domicilio`, { method: 'PATCH', body: { valor } });
      toast.success(`Domicilio de la orden #${o.numero}: ${money(valor)}`);
      if (r.pagoReiniciado) toast(`La orden #${o.numero} tenía pago dividido: vuelva a dividirlo con el nuevo total`, { icon: '⚠️', duration: 6000 });
      setDomicilio(null);
      onChange();
    } catch (e) { toast.error(e.message); }
  };

  const anular = async (o) => {
    const r = await swalBootstrap.fire({
      title: `¿Anular orden #${o.numero}?`, text: `${o.cliente?.nombre} — ${money(o.total)}. No se sumará a las ventas.`,
      icon: 'warning', showCancelButton: true, confirmButtonText: 'Sí, anular', cancelButtonText: 'Volver'
    });
    if (!r.isConfirmed) return;
    try {
      await api(`/api/orders/${o._id}/estado`, { method: 'PATCH', body: { estado: 'Cancelado' } });
      toast.success('Orden anulada');
      onChange();
    } catch (e) { toast.error(e.message); }
  };

  return (
    <div className="card-soft">
      <div className="p-3 d-flex flex-wrap gap-2 align-items-center border-bottom">
        <h6 className="fw-bold m-0 me-auto"><i className="bi bi-list-ul me-2"></i>Órdenes del turno ({ordenes.length})</h6>
        <input type="search" className="form-control form-control-sm" style={{ maxWidth: 240 }} placeholder="Buscar #, mesa, cliente…" value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <div className="px-3 py-2 border-bottom filter-scroll">
        {FILTROS.map(f => {
          const n = ordenes.filter(f.ok).length;
          return (
            <button key={f.id} className={`filter-btn filter-btn-sm ${filtro === f.id ? 'active' : ''}`} onClick={() => setFiltro(f.id)} disabled={f.id !== 'todas' && n === 0}>
              {f.icono && <i className={`bi ${f.icono} me-1`}></i>}{f.label} <span className="opacity-75 ms-1">{n}</span>
              {f.id === 'domicilios' && faltanDom > 0 && <span className="badge bg-warning text-dark ms-1" title="Domicilios sin valor">{faltanDom} sin valor</span>}
            </button>
          );
        })}
      </div>
      <div className="table-responsive">
        <table className="table table-hover align-middle mb-0 small table-sm-touch tabla-ordenes">
          <thead className="table-light">
            <tr><th className="ps-3">{soloDomicilios ? 'Dom.' : '#'}</th><th>Hora</th><th>Tipo</th><th>Cliente</th><th>Estado</th><th>Pago</th><th className="text-end">Total</th><th className="text-end pe-3">Acciones</th></tr>
          </thead>
          <tbody>
            {visibles.map(o => {
              const cancelada = o.estado === 'Cancelado';
              return (
                <Fragment key={o._id}>
                  <tr className={`fila-orden ${cancelada ? 'text-decoration-line-through text-muted' : ''}`}>
                    <td className="ps-3 fw-bold c-num">
                      {soloDomicilios
                        ? <><span className="fs-6">{o.numeroDomicilio ?? '—'}</span><div className="small text-muted fw-normal">#{o.numero}</div></>
                        : (o.numero ?? '—')}
                    </td>
                    <td className="c-hora">{hora(o.fecha)}</td>
                    <td className="c-tipo">
                      {o.tipo === 'Mesa' ? `Mesa ${o.numeroMesa}` : o.tipo === 'Llevar' && o.origen === 'Web' ? 'Recoger' : o.tipo}
                      {o.numeroDomicilio && !soloDomicilios && <span className="badge bg-danger-subtle text-danger-emphasis ms-1" title="Consecutivo de domicilios del día">Dom. {o.numeroDomicilio}</span>}
                      {o.origen === 'Web' && <span className="badge bg-info-subtle text-info-emphasis ms-1">Web</span>}
                      {o.horaProgramada && <div className="small text-primary fw-semibold"><i className="bi bi-alarm me-1"></i>{hora(o.horaProgramada)}</div>}
                    </td>
                    <td className="text-truncate c-cliente" style={{ maxWidth: 200 }}>
                      {o.cliente?.nombre}
                      {o.tipo === 'Domicilio' && o.cliente?.direccion && <div className="small text-muted text-truncate" title={o.cliente.direccion}><i className="bi bi-geo-alt me-1"></i>{o.cliente.direccion}</div>}
                    </td>
                    <td className="c-estado"><span className={`badge ${ESTADO_BADGE[o.estado] || 'bg-secondary'}`}>{o.estado}</span></td>
                    <td className="c-pago">
                      <select className="form-select form-select-sm" style={{ minWidth: 120 }} disabled={cancelada} aria-label={`Método de pago de la orden #${o.numero}`}
                        value={o.pagos?.length ? DIVIDIR : METODOS_PAGO.some(m => m.id === o.cliente?.metodoPago) ? o.cliente.metodoPago : 'Efectivo'}
                        onChange={e => (e.target.value === DIVIDIR ? abrirDivision(o) : cambiarPago(o, e.target.value))}>
                        {METODOS_PAGO.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
                        <option value={DIVIDIR}>{o.pagos?.length ? 'Dividido ✎' : 'Dividir pago…'}</option>
                      </select>
                      {o.pagos?.length > 0 && (
                        <button className="btn btn-link btn-sm p-0 small text-start text-decoration-none" onClick={() => abrirDivision(o)} title="Editar pago dividido">
                          {textoPago(o)}
                        </button>
                      )}
                    </td>
                    <td className="text-end fw-bold c-total">
                      {money(o.total)}
                      {o.tipo === 'Domicilio' && !cancelada && (o.valorDomicilio
                        ? <button className="btn btn-link btn-sm p-0 d-block ms-auto small fw-normal text-muted text-decoration-none" title="Corregir valor del domicilio"
                            onClick={() => setDomicilio({ id: o._id, valor: String(o.valorDomicilio) })}>incl. dom. {money(o.valorDomicilio)} <i className="bi bi-pencil"></i></button>
                        : <button className="btn btn-warning btn-sm py-0 px-2 d-block ms-auto mt-1 fw-semibold text-nowrap"
                            onClick={() => setDomicilio({ id: o._id, valor: '' })}><i className="bi bi-bicycle me-1"></i>Poner domicilio</button>)}
                    </td>
                    <td className="text-end pe-3 text-nowrap c-acc">
                      {o.estado === 'Listo' && (
                        <button className="btn btn-sm btn-success me-1 fw-semibold" onClick={() => entregar(o)} title="Marcar como entregada"><i className="bi bi-box-arrow-right me-1"></i>Entregar</button>
                      )}
                      <button className="btn btn-sm btn-outline-secondary me-1" onClick={() => setAbierta(abierta === o._id ? null : o._id)} title="Ver detalle"><i className="bi bi-eye"></i></button>
                      {!cancelada && <button className="btn btn-sm btn-outline-primary me-1" onClick={() => setEditando(editando === o._id ? null : o._id)} title="Editar pedido (tamaño, cantidad, quitar)"><i className="bi bi-pencil-square"></i></button>}
                      <button className="btn btn-sm btn-outline-dark me-1" onClick={() => printOrder(o, 'cliente')} title="Imprimir factura"><i className="bi bi-receipt"></i></button>
                      <button className="btn btn-sm btn-outline-dark me-1" onClick={() => printOrder(o, 'cocina')} title="Imprimir comanda"><i className="bi bi-printer"></i></button>
                      {!cancelada && <button className="btn btn-sm btn-outline-danger" onClick={() => anular(o)} title="Anular"><i className="bi bi-x-circle"></i></button>}
                    </td>
                  </tr>
                  {editando === o._id && (
                    <tr className="table-info">
                      <td colSpan={8} className="ps-4 py-2">
                        <EditarOrden orden={o} onClose={() => setEditando(null)} onSaved={() => { setEditando(null); onChange(); }} />
                      </td>
                    </tr>
                  )}
                  {domicilio?.id === o._id && (
                    <tr className="table-warning">
                      <td colSpan={8} className="ps-4 py-2">
                        <form className="d-flex flex-wrap gap-2 align-items-center" onSubmit={e => { e.preventDefault(); guardarDomicilio(o); }}>
                          <span className="small fw-bold">Valor del domicilio · orden #{o.numero}{o.cliente?.direccion && <span className="fw-normal text-muted"> · {o.cliente.direccion}</span>}</span>
                          <div className="input-group input-group-sm" style={{ maxWidth: 180 }}>
                            <span className="input-group-text">$</span>
                            <input className="form-control fw-bold" type="number" inputMode="numeric" min={DOMICILIO_MINIMO} step="500" autoFocus
                              placeholder={`Mín. ${DOMICILIO_MINIMO}`} aria-label="Valor del domicilio"
                              value={domicilio.valor} onChange={e => setDomicilio(d => ({ ...d, valor: e.target.value }))} />
                          </div>
                          <button className="btn btn-sm btn-dark"><i className="bi bi-check-lg me-1"></i>Guardar</button>
                          <button type="button" className="btn btn-sm btn-outline-secondary" onClick={() => setDomicilio(null)}>Cancelar</button>
                          <span className="small text-muted w-100">Queda guardado: la próxima vez que pidan a esta dirección se pone solo.</span>
                        </form>
                      </td>
                    </tr>
                  )}
                  {dividiendo?.id === o._id && (
                    <tr className="table-warning">
                      <td colSpan={8} className="ps-4 py-2">
                        <div className="d-flex flex-wrap gap-3 align-items-start">
                          <div style={{ minWidth: 280, maxWidth: 380 }} className="flex-grow-1">
                            <div className="small fw-bold mb-1">Pago dividido de la orden #{o.numero} · total {money(o.total)}</div>
                            <PagoDividido total={o.total} partes={dividiendo.partes} onChange={partes => setDividiendo(d => ({ ...d, partes }))} />
                          </div>
                          <div className="d-flex gap-2">
                            <button className="btn btn-sm btn-dark" onClick={() => guardarDivision(o)}><i className="bi bi-check-lg me-1"></i>Guardar</button>
                            <button className="btn btn-sm btn-outline-secondary" onClick={() => setDividiendo(null)}>Cancelar</button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                  {abierta === o._id && (
                    <tr className="table-light">
                      <td colSpan={8} className="ps-4">
                        {o.items.map((i, idx) => (
                          <div key={idx}>{i.agregadoEn && <span className="badge bg-warning text-dark me-1" title="Adicionado después">+ {hora(i.agregadoEn)}</span>}{i.modificadoEn && <span className="badge bg-primary me-1" title="Cambiado por caja">Cambio {hora(i.modificadoEn)}</span>}{cantidadConTamano(i)} {i.nombre} — {money(i.precio * i.cantidad)}{i.nota && <em className="text-warning-emphasis"> · {i.nota}</em>}</div>
                        ))}
                        {o.valorDomicilio > 0 && <div>Domicilio — {money(o.valorDomicilio)}</div>}
                        {o.cambios?.map((c, k) => (
                          <div key={k} className="text-primary-emphasis"><i className="bi bi-pencil-square me-1"></i>{hora(c.en)} · {c.por}: {c.detalle.join(' · ')}</div>
                        ))}
                        {o.anuladoPor && <div className="text-danger mt-1"><i className="bi bi-x-circle me-1"></i>Anulada por {o.anuladoPor}{o.anuladoEn && ` a las ${hora(o.anuladoEn)}`}</div>}
                        <div className="text-muted mt-1">Registró: {o.usuario || '—'}{o.cliente?.telefono && ` · Tel: ${o.cliente.telefono}`}{o.tipo === 'Domicilio' && ` · ${o.cliente?.direccion}`}</div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {visibles.length === 0 && <tr><td colSpan={8} className="text-center text-muted py-4">Sin órdenes</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
