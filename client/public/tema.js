// Aplica el tema guardado ANTES de pintar la página: sin destello blanco al abrir en modo oscuro.
// Cada restaurante guarda el suyo: /puntochino -> "puntochino:tema".
try {
  var restaurante = location.pathname.split('/')[1];
  var guardado = localStorage.getItem(restaurante + ':tema');
  // Sin elección guardada, el menú de clientes sigue el modo del teléfono (las pantallas del personal quedan en claro)
  var menu = !location.pathname.split('/')[2];
  var oscuro = guardado ? guardado === 'oscuro' : menu && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (oscuro) document.documentElement.setAttribute('data-bs-theme', 'dark');
} catch { /* sin almacenamiento: modo claro */ }
