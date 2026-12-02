/**
 * Helpers de fecha en zona horaria de Lima (UTC-5).
 *
 * Perú NO usa horario de verano, por lo que el offset es constante: -5h.
 * El bug que se viene arrastrando es que `new Date().toISOString().split('T')[0]`
 * devuelve la fecha en UTC, no en Lima. Entre 19:00 y 23:59 hora local, eso
 * adelanta un día y los registros (compras, cobros, comprobantes, etc.)
 * se guardan con la fecha de mañana.
 */

const LIMA_OFFSET_MS = 5 * 60 * 60 * 1000 // 5 horas en milisegundos

/**
 * Devuelve la fecha de HOY en Lima en formato YYYY-MM-DD.
 * Reemplaza a `new Date().toISOString().split('T')[0]`.
 */
export function hoyLima(): string {
  return new Date(Date.now() - LIMA_OFFSET_MS).toISOString().split('T')[0]
}

/**
 * Devuelve el momento actual en Lima como ISO string (sin Z al final
 * para que se interprete como local). Útil para timestamps que se
 * guardan como `timestamp without time zone`.
 *
 * Para columnas `timestamptz` usa `new Date().toISOString()` directamente,
 * Postgres ya convierte correctamente con UTC.
 */
export function ahoraLimaISO(): string {
  return new Date(Date.now() - LIMA_OFFSET_MS).toISOString().slice(0, -1)
}

/**
 * Convierte una fecha (Date | string) a YYYY-MM-DD interpretada en Lima.
 */
export function fechaLima(d: Date | string): string {
  const date = typeof d === 'string' ? new Date(d) : d
  return new Date(date.getTime() - LIMA_OFFSET_MS).toISOString().split('T')[0]
}

/**
 * El principio y el fin de un día de Lima, para filtrar por `created_at`.
 *
 * Hace falta cuando lo que interesa es CUÁNDO se registró algo y no la fecha
 * que el documento lleva impresa. En AGROCAR no son lo mismo: el comprobante
 * hereda la fecha de despacho del pedido, así que lo que se factura hoy para
 * repartir mañana queda fechado mañana. Para saber qué hizo cada persona un
 * día, hay que mirar el momento del registro.
 *
 * Devuelve el rango con el huso de Lima explícito, para que la comparación no
 * dependa de en qué zona horaria esté corriendo el servidor.
 */
export function rangoDiaLima(fecha: string): { desde: string; hasta: string } {
  const siguiente = new Date(fecha + 'T12:00:00-05:00')
  siguiente.setDate(siguiente.getDate() + 1)
  return {
    desde: `${fecha}T00:00:00-05:00`,
    hasta: `${siguiente.toISOString().slice(0, 10)}T00:00:00-05:00`,
  }
}

/**
 * Hora de Lima, "05:21 p. m.", igual en el servidor y en el navegador.
 *
 * toLocaleTimeString('es-PE') sin timeZone escribe la hora del servidor (UTC,
 * cinco horas más) y, aun con timeZone, Node y el navegador no ponen los mismos
 * espacios en "p. m."; la diferencia hace que React redibuje la página entera
 * al abrirla. Las horas y minutos en números sí salen iguales.
 */
const HORA_LIMA = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', hour12: false,
})
export function horaLima(d: Date | string): string {
  const partes = HORA_LIMA.formatToParts(typeof d === 'string' ? new Date(d) : d)
  const h = Number(partes.find((p) => p.type === 'hour')?.value ?? 0) % 24
  const m = partes.find((p) => p.type === 'minute')?.value ?? '00'
  return `${String(h % 12 || 12).padStart(2, '0')}:${m} ${h < 12 ? 'a. m.' : 'p. m.'}`
}

/**
 * Desde cuántos días hacia adelante una fecha de despacho se considera
 * sospechosa. Son los mismos 7 días que Facturación acepta adelantar la
 * emisión (MAX_DIAS_ANTICIPO): pasado ese tope el comprobante sale con la
 * fecha de hoy y no con la del reparto.
 *
 * Caso real (B002-2895, 30/11/2026): un pedido para el 01/12 quedó con
 * despacho 01/01/2027 por un error en el calendario del celular. La boleta
 * salió con fecha 30/11 y el pedido no aparecía en el movimiento del 01/12.
 * No se bloquea —puede haber pedidos programados de verdad—, pero se avisa en
 * rojo para que quien lo registra lo note.
 */
export const DIAS_AVISO_DESPACHO = 7

/** Días de calendario entre hoy (Lima) y una fecha YYYY-MM-DD. */
export function diasDesdeHoy(fecha: string): number {
  const a = Date.parse(`${hoyLima()}T00:00:00Z`)
  const b = Date.parse(`${fecha}T00:00:00Z`)
  return Math.round((b - a) / 86_400_000)
}

/** La fecha de despacho está más adelantada de lo normal. */
export function despachoMuyAdelantado(fecha?: string | null): boolean {
  if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false
  return diasDesdeHoy(fecha) > DIAS_AVISO_DESPACHO
}
