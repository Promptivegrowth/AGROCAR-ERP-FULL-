/**
 * Búsqueda de clientes por nombre, documento, teléfono, dirección y zona.
 *
 * Daniel (12/2026): "adicionar búsqueda de clientes por dirección y zona para
 * tener más facilidad de ubicar, para el aplicativo también".
 *
 * Las direcciones vienen escritas de mil maneras ("MDO.GRAU PTO.99",
 * "CAL.MOD.MOLINA/HUASCAR # 1500"), así que se compara sin tildes, sin
 * mayúsculas y sin signos, palabra por palabra: "grau 99" encuentra
 * "MDO.GRAU PTO.99 SEC.MENUDENCIAS" y "zona 13" encuentra a los clientes de
 * "ZONA 13 MDO. BOLOGNESI".
 */

export type ClienteBuscable = {
  razon_social?: string | null
  ruc?: string | null
  dni?: string | null
  telefono?: string | null
  direccion?: string | null
  distrito?: string | null
  zona_id?: string | null
  zonas?: { nombre?: string | null } | null
  cliente_direcciones?: { direccion?: string | null }[] | null
}

/** Minúsculas, sin tildes y con los signos convertidos en espacios. */
export function normalizarBusqueda(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim()
}

function palabras(q: string): string[] {
  return normalizarBusqueda(q).split(' ').filter(Boolean)
}

function contieneTodas(texto: string, ps: string[]): boolean {
  return ps.every((p) => texto.includes(p))
}

/**
 * Qué tan bien coincide un cliente, para ordenar los resultados:
 *   4 = por nombre, RUC, DNI o teléfono (la búsqueda de siempre va primero)
 *   3 = por el nombre de su zona ("zona 13", "pocollay")
 *   2 = por su dirección, distrito o una dirección de entrega extra
 *   1 = mezclando campos ("rosa grau": nombre + mercado)
 *   0 = no coincide
 */
export function puntajeCliente(
  c: ClienteBuscable,
  q: string,
  nombreZona?: string | null,
): number {
  const ps = palabras(q)
  if (ps.length === 0) return 4
  const principal = normalizarBusqueda(
    [c.razon_social, c.ruc, c.dni, c.telefono].filter(Boolean).join(' '),
  )
  if (contieneTodas(principal, ps)) return 4
  const zona = normalizarBusqueda(nombreZona ?? c.zonas?.nombre)
  if (zona && contieneTodas(zona, ps)) return 3
  const direccion = normalizarBusqueda(
    [c.direccion, c.distrito, ...(c.cliente_direcciones ?? []).map((d) => d.direccion)]
      .filter(Boolean)
      .join(' '),
  )
  if (contieneTodas(direccion, ps)) return 2
  return contieneTodas(`${principal} ${zona} ${direccion}`, ps) ? 1 : 0
}

/**
 * Filtra y ordena por puntaje (ver arriba), respetando el orden original
 * dentro de cada grupo. `zonaDe` da el nombre de la zona cuando la lista no la
 * trae embebida.
 */
export function filtrarClientes<T extends ClienteBuscable>(
  lista: T[],
  q: string,
  zonaDe?: (c: T) => string | null | undefined,
): T[] {
  if (palabras(q).length === 0) return lista
  const grupos: T[][] = [[], [], [], [], []]
  for (const c of lista) grupos[puntajeCliente(c, q, zonaDe?.(c))].push(c)
  const buenos = grupos[4].concat(grupos[3], grupos[2])
  // Las mezclas ("zona 13" → cualquier zona con un "13" en el RUC) solo
  // estorban si ya hay coincidencias claras; se muestran cuando no hay otras.
  return buenos.length > 0 ? buenos : grupos[1]
}

/**
 * Patrón ILIKE para buscar en el servidor (PostgREST): las palabras en orden,
 * con cualquier cosa entre ellas. Quita los caracteres que rompen el filtro
 * `or=(...)`. Devuelve null si no queda nada que buscar.
 *
 * ILIKE no ignora tildes ni la ñ: la "n", la "ñ" y las vocales con tilde se
 * cambian por "_" (cualquier letra), así "vinani" encuentra "VIÑANI" y
 * "peña" encuentra "PENA".
 */
export function patronIlike(q: string): string | null {
  const ps = q
    .replace(/[,()"'\\:*%_.#/]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p.replace(/[nñNÑáéíóúÁÉÍÓÚ]/g, '_'))
  return ps.length ? `%${ps.join('%')}%` : null
}
