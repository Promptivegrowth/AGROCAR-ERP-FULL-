'use client'

import { useEffect, useState, useCallback, useMemo, useRef } from 'react'
import { FileText, Loader2, CheckCircle, AlertCircle, DollarSign, Receipt, Eye, ExternalLink, Search, CalendarClock, ShieldCheck, Truck } from 'lucide-react'
import Link from 'next/link'
import VentaDirectaDialog from './venta-directa-dialog'
import NotaCreditoDialog from './nota-credito-dialog'
import EnviarDocumento from '@/components/erp/enviar-documento'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { formatCurrency, formatDate } from '@/lib/utils'
import { hoyLima, fechaLima, despachoMuyAdelantado } from '@/lib/fechas-pe'
import { useIgv, factorIgv } from '@/lib/igv'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AvisoFechaDespacho } from '@/components/shared/aviso-fecha-despacho'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { puedeEmitirFactura, serieDeTipoComprobante, tipoComprobanteSugerido } from '@/lib/cliente-utils'

const ESTADO_SUNAT: Record<string, { label: string; className: string }> = {
  emitido: { label: 'Emitido', className: 'bg-blue-100 text-blue-700' },
  enviado_sunat: { label: 'Enviado SUNAT', className: 'bg-yellow-100 text-yellow-700' },
  aceptado: { label: 'Aceptado', className: 'bg-green-100 text-green-700' },
  rechazado: { label: 'Rechazado', className: 'bg-red-100 text-red-700' },
  anulado: { label: 'Anulado', className: 'bg-gray-100 text-gray-500' },
}

/**
 * Como se llama cada tipo de comprobante en pantalla.
 *
 * La lista mostraba el nombre interno tal cual -"nota_pedido_interna"- y en
 * otras pantallas un ternario que solo distinguia factura, con lo que un
 * documento interno se leia como "Boleta". Daniel llego a creer que el sistema
 * seguia emitiendo boletas cuando en realidad emitia bien y el cartel mentia.
 */
const NOMBRE_COMPROBANTE: Record<string, string> = {
  factura: 'Factura',
  boleta: 'Boleta',
  nota_pedido_interna: 'Doc. interno',
  nota_credito: 'Nota de crédito',
}

/**
 * Lo que la pantalla necesita de cada comprobante.
 *
 * Vive en una constante porque hay dos consultas que lo piden -la del periodo
 * y la busqueda en todo el historial- y tienen que devolver exactamente la
 * misma forma: la tabla es una sola.
 */
const COLUMNAS_COMPROBANTE = `
  id, serie, numero, tipo, fecha_emision, fecha_despacho, created_at, total, estado, cliente_id, pedido_id,
  editado, editado_at, enviado_sunat,
  sunat_estado, sunat_codigo, sunat_mensaje, sunat_modo,
  cliente_externo_nombre, cliente_externo_doc,
  clientes(razon_social, ruc, dni, telefono, email),
  pedidos(numero, profiles!pedidos_vendedor_id_fkey(full_name))
`

const MESES_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'setiembre', 'octubre', 'noviembre', 'diciembre',
]

/** "2026-09" -> "setiembre 2026". */
function nombrePeriodo(periodo: string): string {
  const [anio, mes] = periodo.split('-')
  return `${MESES_ES[Number(mes) - 1]} ${anio}`
}

/** El ultimo dia del mes, para cerrar el rango de la consulta. */
function finDePeriodo(periodo: string): string {
  const [anio, mes] = periodo.split('-').map(Number)
  return new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10)
}

/**
 * Cuantos dias puede adelantarse la impresion al reparto.
 *
 * El caso real es el sabado facturando lo que sale el lunes: dos dias. Siete
 * deja lugar a un feriado largo de por medio y sigue estando lejos de una
 * fecha puesta por error. Un pedido programado para dentro de un mes no se
 * factura hoy: se factura cuando le toque.
 */
const MAX_DIAS_ANTICIPO = 7

/**
 * La fecha con la que se emite el comprobante: la del reparto.
 *
 * El Reglamento de Comprobantes de Pago (art. 5) manda emitir en el momento en
 * que se entrega el bien. La mercaderia sale el dia del despacho, asi que esa
 * es la fecha de emision que corresponde -aunque el papel se imprima antes-.
 *
 * Y el papel se imprime antes por obligacion, no por comodidad: el camion sale
 * 3:30 de la manana y a esa hora no hay nadie en la oficina para imprimir. Todo
 * queda impreso la noche anterior, y sale con la fecha del dia en que se
 * reparte.
 *
 * Que el comprobante lleve una fecha que todavia no llego no es problema
 * mientras no se envie: el XML no guarda en ninguna parte cuando se genero ni
 * cuando se firmo -solo IssueDate-, asi que el dia del reparto SUNAT recibe un
 * documento fechado ese mismo dia. Lo que SUNAT si rechaza (codigo 2329, "la
 * fecha de emision se encuentra fuera del limite permitido") es recibir hoy
 * algo fechado manana; de que eso no pase se encarga /api/sunat/enviar, que no
 * declara nada antes de su fecha.
 *
 * A cambio, el plazo de envio -3 dias calendario desde el dia siguiente a la
 * emision, RS 003-2023- empieza a correr el dia del reparto y no dos dias
 * antes.
 */
function fechaEmisionComprobante(fechaDespacho?: string | null): string {
  const hoy = hoyLima()
  if (!fechaDespacho) return hoy
  if (fechaDespacho <= hoy) return fechaDespacho

  const tope = new Date(`${hoy}T12:00:00Z`)
  tope.setUTCDate(tope.getUTCDate() + MAX_DIAS_ANTICIPO)
  return fechaDespacho <= tope.toISOString().slice(0, 10) ? fechaDespacho : hoy
}

import { traerTodo } from '@/lib/supabase/paginar'
import {
  useEstadoSunat, BannerSunat, ChipSunat, BotonDeclarar,
} from './sunat-acciones'

/**
 * Firma el comprobante recien emitido.
 *
 * Firmar es local y no habla con SUNAT: produce el XML con valor legal y el
 * digest que el QR del ticket necesita en su ultimo campo. Como el ticket se
 * imprime en el momento de la venta -mucho antes de declarar el comprobante-,
 * sin este paso el QR saldria incompleto en cada impresion.
 *
 * Nunca interrumpe la emision. El comprobante ya existe y el pedido ya quedo
 * facturado; si la firma falla, el ticket sale con el QR sin el valor resumen
 * -la norma lo permite- y se vuelve a firmar despues.
 */
async function firmarComprobante(comprobanteId: string): Promise<void> {
  try {
    await fetch('/api/sunat/firmar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comprobante_id: comprobanteId }),
    })
  } catch {
    // Sin red o sin certificado cargado: se firma en otro momento.
  }
}

export default function FacturacionPage() {
  const supabase = createClient()

  const [pedidosPendientes, setPedidosPendientes] = useState<any[]>([])
  const [comprobantes, setComprobantes] = useState<any[]>([])
  const [userRole, setUserRole] = useState<string | null>(null)
  // Impresión por rangos
  const [seleccionados, setSeleccionados] = useState<Set<string>>(new Set())
  // Contra que servicio esta hablando el sistema: lo deciden el servidor y la
  // configuracion, nunca esta pantalla.
  const estadoSunat = useEstadoSunat()
  const [filtroDesde, setFiltroDesde] = useState<string>('')
  const [filtroHasta, setFiltroHasta] = useState<string>('')
  const [filtroTipo, setFiltroTipo] = useState<'todos' | 'factura' | 'boleta' | 'nota_pedido_interna'>('todos')
  // Búsqueda libre: número/serie de comprobante, número de pedido, RUC/DNI,
  // nombre del cliente o nombre del vendedor — para ubicar facturas rápido.
  const [filtroBusqueda, setFiltroBusqueda] = useState<string>('')

  /*
   * El periodo que se esta mirando, y el corte de lo que se trae del servidor.
   *
   * Antes la pantalla pedia TODOS los comprobantes de una, con un tope de 1000.
   * Con 35 por dia ese tope se cruzaba en septiembre, y al cruzarlo los
   * comprobantes mas viejos desaparecian de la pantalla sin ningun aviso: la
   * consulta simplemente devolvia los primeros mil.
   *
   * Ahora se trae un mes por vez. Daniel lo pidio asi -"que se guarden por
   * periodo mes a mes, y si se requiere ver algun documento pasado que se
   * ubique segun el mes que le corresponde"- y de paso la pantalla deja de
   * crecer para siempre: en enero pesa lo mismo que hoy.
   */
  const [periodo, setPeriodo] = useState<string>(() => hoyLima().slice(0, 7))
  const [periodoMasViejo, setPeriodoMasViejo] = useState<string | null>(null)
  /*
   * El mes del comprobante mas nuevo. Puede ser POSTERIOR al de hoy: la
   * emision lleva la fecha del reparto, y el 30/09 a la noche se emitieron los
   * 82 comprobantes del 01/10. La lista de meses llegaba solo hasta el actual,
   * asi que octubre no se podia elegir y Daniel no veia nada de lo emitido.
   */
  const [periodoMasNuevo, setPeriodoMasNuevo] = useState<string | null>(null)
  const ultimaCarga = useRef(0)

  /*
   * Buscar en todo el historial, para cuando no se sabe de que mes es.
   * Reemplaza lo cargado por los resultados hasta que se vuelva al periodo.
   */
  const [busquedaGlobal, setBusquedaGlobal] = useState(false)
  const [buscandoGlobal, setBuscandoGlobal] = useState(false)
  // Edición controlada
  const [editarOpen, setEditarOpen] = useState(false)
  const [editComp, setEditComp] = useState<any>(null)
  const [editItems, setEditItems] = useState<any[]>([])
  // Edición de cliente (razón social) en comprobantes — para reventa
  const [editClienteOpen, setEditClienteOpen] = useState(false)
  const [editClienteNombre, setEditClienteNombre] = useState('')
  const [editClienteDoc, setEditClienteDoc] = useState('')
  const [editClienteMotivo, setEditClienteMotivo] = useState('')
  // ID del cliente registrado seleccionado (null = cliente externo / texto libre)
  const [editClienteId, setEditClienteId] = useState<string | null>(null)
  // Lista de clientes registrados (lazy load al abrir el dialog)
  const [clientesLista, setClientesLista] = useState<Array<{ id: string; razon_social: string; ruc: string | null; dni: string | null }>>([])
  const [showClienteDropdown, setShowClienteDropdown] = useState(false)
  // Anulación
  const [anularOpen, setAnularOpen] = useState(false)
  const [anularComp, setAnularComp] = useState<any>(null)
  const [anularMotivo, setAnularMotivo] = useState('')
  // ¿La venta existió? (migración 154). Sin respuesta por defecto: hay que elegir.
  const [anularVentaExiste, setAnularVentaExiste] = useState<boolean | null>(null)
  const [anularSaving, setAnularSaving] = useState(false)
  // Guía de remisión
  const [guiaOpen, setGuiaOpen] = useState(false)
  const [guiaComp, setGuiaComp] = useState<any>(null)
  // El diálogo se abre antes de que lleguen los datos del cliente: mientras
  // tanto no se puede afirmar que no tenga dirección ni dejar los del anterior.
  const [guiaCargando, setGuiaCargando] = useState(false)
  const [ncOpen, setNcOpen] = useState(false)
  const [ncCompId, setNcCompId] = useState<string | null>(null)
  const [guiaSaving, setGuiaSaving] = useState(false)
  const [guiaForm, setGuiaForm] = useState({
    fecha_inicio_traslado: '',
    motivo_traslado: 'venta',
    motivo_descripcion: '',
    punto_partida: '',
    punto_llegada: '',
    peso_bruto: '',
    vehiculo_placa: '',
    conductor_nombre: '',
    conductor_doc: '',
    conductor_licencia: '',
    modalidad: 'privado',
    transportista_razon_social: '',
    transportista_ruc: '',
  })
  // Catálogos para la guía: flota y conductores del sistema + ítems a trasladar
  const [guiaVehiculos, setGuiaVehiculos] = useState<any[]>([])
  const [guiaConductores, setGuiaConductores] = useState<any[]>([])
  const [guiaItems, setGuiaItems] = useState<any[]>([])
  const [editHistorial, setEditHistorial] = useState<any[]>([])
  /*
   * Vendedor del comprobante. Daniel, 21/10: "no asigné vendedor y ya lo emití
   * factura". El vendedor vive en el pedido; las reglas (quién puede, pedido
   * cancelado, liquidaciones de comisión) las pone asignar_vendedor_pedido.
   */
  const [editVendedor, setEditVendedor] = useState<{ pedidoId: string | null; id: string | null; nombre: string | null }>({ pedidoId: null, id: null, nombre: null })
  const [vendedoresOpts, setVendedoresOpts] = useState<{ id: string; full_name: string }[]>([])
  const [vendedorElegido, setVendedorElegido] = useState('')
  const [vendedorGuardando, setVendedorGuardando] = useState(false)
  /*
   * Agregar un producto al comprobante. Daniel: "en editar comprobante no
   * puedo agregar producto". Los productos vienen con el precio de la lista del
   * cliente, que se puede cambiar.
   */
  const [productosParaAgregar, setProductosParaAgregar] = useState<{ id: string; codigo: string; nombre: string; precio: number | null }[]>([])
  const [nuevoItem, setNuevoItem] = useState({ producto_id: '', cantidad: '', precio: '' })
  // Buscador del producto a agregar. Daniel: "no se puede buscar por nombre"
  // en la lista desplegable de 68 productos.
  const [buscarProducto, setBuscarProducto] = useState('')
  const [listaAbierta, setListaAbierta] = useState(false)
  const [editNota, setEditNota] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const [tipoCambio, setTipoCambio] = useState<number | null>(null)
  const [tipoCambioFecha, setTipoCambioFecha] = useState<string | null>(null)
  const [facturarDialog, setFacturarDialog] = useState(false)
  const [pedidoSeleccionado, setPedidoSeleccionado] = useState<any>(null)
  const [tipoComprobante, setTipoComprobante] = useState<string>('factura')
  const [serie, setSerie] = useState('F002')
  const [saving, setSaving] = useState(false)
  const [successMsg, setSuccessMsg] = useState('')
  const [ventaDirectaOpen, setVentaDirectaOpen] = useState(false)
  const [comprobanteEmitidoId, setComprobanteEmitidoId] = useState<string | null>(null)
  const [comprobanteEmitidoLabel, setComprobanteEmitidoLabel] = useState<string>('')
  const [emisionLoteActiva, setEmisionLoteActiva] = useState<string | null>(null)
  // La tasa de IGV, de la configuracion. Manda la base al emitir; esto es
  // para que lo que se muestra coincida con lo que se va a guardar.
  const igvPct = useIgv()
  const [progresoLote, setProgresoLote] = useState<{ actual: number; total: number; exitosos: number; fallos: number } | null>(null)

  const loadData = useCallback(async () => {
    /*
     * Solo cuenta la ultima carga pedida. A fin de mes la pantalla pide el mes
     * de hoy y enseguida salta al de lo emitido para el reparto: si la
     * respuesta del primero llegaba despues, pisaba la del segundo y quedaba
     * "octubre" elegido con la lista de septiembre, vacia.
     */
    const estaCarga = ++ultimaCarga.current
    setLoading(true)
    setBusquedaGlobal(false)

    // `comp` ya viene como lista: `traerTodo` devuelve las filas, no la
    // respuesta con `data`.
    const [{ data: pedidos }, comp, { data: tc }] = await Promise.all([
      (supabase as any)
        .from('pedidos')
        .select(`
          id, numero, subtotal, igv, incluir_igv, total, estado, created_at, cliente_id,
          fecha_pedido, fecha_despacho, solicitud_mayorista, lista_precio_aplicada, notas,
          clientes(razon_social, ruc, dni, tipo_comprobante_preferido, credito_dias, lista_precio_id)
        `)
        .eq('estado', 'enviado')
        .order('created_at', { ascending: true }),
      /*
       * Un mes por vez, y de a paginas.
       *
       * El corte por mes lo hace el servidor: traer todo y filtrar despues era
       * lo que hacia que se perdieran los viejos. Pero un mes ya ronda los
       * 1.100 comprobantes, y Supabase corta en mil pase lo que pase: pedir
       * `.limit(5000)` no levanta ese tope, lo impone el servidor y gana. Asi
       * que se pide de a mil hasta que no queden.
       */
      traerTodo<any>((desde, hasta) => supabase
        .from('comprobantes')
        .select(COLUMNAS_COMPROBANTE)
        .gte('fecha_emision', `${periodo}-01`)
        .lte('fecha_emision', finDePeriodo(periodo))
        // Pedido de Daniel: agrupado por serie y en orden correlativo — las
        // boletas juntas y las facturas juntas, no mezcladas por fecha.
        .order('serie', { ascending: true })
        .order('numero', { ascending: false })
        .range(desde, hasta)),
      // TC más reciente disponible (si hoy no hay, usa el último día hábil)
      supabase
        .from('tipo_cambio')
        .select('fecha, compra, venta')
        .order('fecha', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])
    if (estaCarga !== ultimaCarga.current) return

    setPedidosPendientes(pedidos ?? [])
    setComprobantes(comp ?? [])
    if (tc) {
      setTipoCambio(Number(tc.venta ?? 0) || null)
      setTipoCambioFecha(tc.fecha ?? null)
    } else {
      setTipoCambio(null)
      setTipoCambioFecha(null)
    }
    setLoading(false)
  }, [periodo])

  useEffect(() => { loadData() }, [loadData])

  /*
   * Desde que mes y hasta que mes hay comprobantes. Se pregunta una sola vez y
   * con una fila por punta: alcanza para armar la lista de periodos sin
   * traerse el historial.
   */
  useEffect(() => {
    let vivo = true
    const punta = (ascending: boolean) => (supabase as any)
      .from('comprobantes')
      .select('fecha_emision')
      .order('fecha_emision', { ascending })
      .limit(1)
      .maybeSingle()
    ;(async () => {
      const [{ data: viejo }, { data: nuevo }] = await Promise.all([punta(true), punta(false)])
      if (!vivo) return
      if (viejo?.fecha_emision) setPeriodoMasViejo(String(viejo.fecha_emision).slice(0, 7))
      if (nuevo?.fecha_emision) {
        const mes = String(nuevo.fecha_emision).slice(0, 7)
        setPeriodoMasNuevo(mes)
        // Al abrir a fin de mes con lo del reparto de mañana ya emitido, se
        // muestra ese mes: es lo que se acaba de emitir y lo que se va a
        // imprimir. Solo si se sigue en el mes de hoy, sin pisar una eleccion.
        const actual = hoyLima().slice(0, 7)
        if (mes > actual) setPeriodo((p) => (p === actual ? mes : p))
      }
    })()
    return () => { vivo = false }
    // Se vuelve a preguntar con cada recarga de la lista: si se emite con la
    // pantalla abierta, el mes nuevo tiene que aparecer sin recargar la página.
  }, [supabase, comprobantes])

  // Refresco en tiempo real: cuando un vendedor crea un pedido o se emite/edita
  // un comprobante, la página se actualiza sola sin recargar.
  useEffect(() => {
    const channel = supabase
      .channel('facturacion-realtime')
      // Mientras se esta mirando el resultado de una busqueda en todo el
      // historial, un refresco automatico lo borraria de la pantalla.
      .on('postgres_changes' as any, { event: '*', schema: 'public', table: 'pedidos' },
        () => { if (!busquedaGlobal) loadData() })
      .on('postgres_changes' as any, { event: '*', schema: 'public', table: 'comprobantes' },
        () => { if (!busquedaGlobal) loadData() })
      .subscribe()
    return () => { void supabase.removeChannel(channel) }
  }, [supabase, loadData, busquedaGlobal])

  // Cargar rol del usuario para gating de edición (solo admin/gerente/facturador editan)
  useEffect(() => {
    let active = true
    ;(async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user || !active) return
      const { data: prof } = await supabase.from('profiles').select('role').eq('id', user.id).maybeSingle()
      if (active) setUserRole((prof as any)?.role ?? null)
    })()
    return () => { active = false }
  }, [supabase])

  /*
   * Los meses que se pueden elegir: desde el primer comprobante hasta hoy, o
   * hasta el ultimo comprobante si es de un mes posterior. El mas reciente
   * arriba. Se arman con fechas sueltas, sin consultar el historial.
   */
  const periodosDisponibles = useMemo(() => {
    const actual = hoyLima().slice(0, 7)
    const tope = periodoMasNuevo && periodoMasNuevo > actual ? periodoMasNuevo : actual
    const lista: string[] = []
    let [anio, mes] = (periodoMasViejo && periodoMasViejo < actual ? periodoMasViejo : actual)
      .split('-').map(Number)
    const [anioTope, mesTope] = tope.split('-').map(Number)
    while (anio < anioTope || (anio === anioTope && mes <= mesTope)) {
      lista.push(`${anio}-${String(mes).padStart(2, '0')}`)
      mes += 1
      if (mes > 12) { mes = 1; anio += 1 }
    }
    // Por las dudas: si alguien mira un periodo fuera del rango, que igual este.
    if (!lista.includes(periodo)) lista.push(periodo)
    return lista.reverse()
  }, [periodoMasViejo, periodoMasNuevo, periodo])

  /**
   * Buscar un comprobante en todo el historial, sin saber de que mes es.
   *
   * El selector de periodo cubre el caso normal -Daniel pidio poder ir al mes
   * que corresponde-, pero cuando alguien tiene el numero en la mano y no la
   * fecha, recorrer mes por mes es incomodo. Esto pregunta al servidor por
   * todos los periodos a la vez.
   *
   * Son dos consultas porque el nombre del cliente vive en otra tabla y no se
   * puede combinar en un solo "o" con las columnas del comprobante. Se juntan
   * los resultados y se sacan los repetidos.
   */
  const buscarEnTodoElHistorial = async () => {
    const q = filtroBusqueda.trim()
    if (q.length < 2) return
    setBuscandoGlobal(true)

    /*
     * Un numero completo se busca exacto; lo demas, por parecido.
     *
     * Si alguien escribe "B002-00000013" quiere ESE comprobante. Buscandolo por
     * parecido salian dieciocho, porque "13" tambien esta adentro de "00000130"
     * y de "00000131". Cuando la busqueda tiene forma de serie y numero se
     * consulta por igualdad y se termina el ruido.
     */
    const completo = q.match(/^([A-Za-z]\d{3})\s*-\s*(\d+)$/)
    let condiciones: string
    if (completo) {
      const [, serie, numero] = completo
      const sinCeros = numero.replace(/^0+/, '') || '0'
      const numeros = Array.from(new Set([numero, sinCeros, sinCeros.padStart(8, '0')]))
      condiciones = `and(serie.eq.${serie.toUpperCase()},or(${
        numeros.map((n) => `numero.eq.${n}`).join(',')}))`
    } else {
      // "123" tiene que encontrar al que esta guardado como "00000123", y al reves.
      const sinCeros = q.replace(/^0+/, '')
      const variantes = Array.from(new Set(
        [q, sinCeros, sinCeros.padStart(8, '0')].filter((v) => v.length > 0)))
      condiciones = [
        ...variantes.map((v) => `numero.ilike.*${v}*`),
        `serie.ilike.*${q}*`,
        `cliente_externo_nombre.ilike.*${q}*`,
        `cliente_externo_doc.ilike.*${q}*`,
      ].join(',')
    }

    const [porComprobante, porCliente] = await Promise.all([
      (supabase as any).from('comprobantes').select(COLUMNAS_COMPROBANTE)
        .or(condiciones)
        .order('fecha_emision', { ascending: false }).limit(300),
      (supabase as any).from('comprobantes')
        .select(COLUMNAS_COMPROBANTE.replace('clientes(', 'clientes!inner('))
        .or(`razon_social.ilike.*${q}*,ruc.ilike.*${q}*,dni.ilike.*${q}*`,
          { referencedTable: 'clientes' })
        .order('fecha_emision', { ascending: false }).limit(300),
    ])

    const porId = new Map<string, any>()
    for (const c of [...(porComprobante.data ?? []), ...(porCliente.data ?? [])]) {
      porId.set(c.id, c)
    }
    const encontrados = Array.from(porId.values())
      .sort((a, b) => String(b.fecha_emision).localeCompare(String(a.fecha_emision)))

    setComprobantes(encontrados)
    setBusquedaGlobal(true)
    setBuscandoGlobal(false)
  }

  const puedeEditar = userRole === 'administrador' || userRole === 'gerente' || userRole === 'facturador'
  // Corregir la fecha de salida de un comprobante ya emitido es una
  // correccion administrativa, no una tarea de facturacion.
  const puedeCorregirFecha = userRole === 'administrador' || userRole === 'gerente'

  // Filtrar comprobantes según rango de fechas + tipo
  const comprobantesFiltrados = comprobantes.filter((c: any) => {
    if (filtroTipo !== 'todos' && c.tipo !== filtroTipo) return false
    if (filtroDesde && c.fecha_emision < filtroDesde) return false
    if (filtroHasta && c.fecha_emision > filtroHasta) return false
    // Búsqueda libre: número, serie-número, cliente (razón social, RUC, DNI),
    // vendedor (full_name) o número de pedido.
    const q = filtroBusqueda.trim().toLowerCase()
    if (q.length > 0) {
      const numeroPad = `${c.serie}-${String(c.numero).padStart(8, '0')}`.toLowerCase()
      const numeroSimple = String(c.numero ?? '').toLowerCase()
      const cliNombre = (c.clientes?.razon_social ?? c.cliente_externo_nombre ?? '').toLowerCase()
      const cliDoc = (c.clientes?.ruc ?? c.clientes?.dni ?? c.cliente_externo_doc ?? '').toLowerCase()
      const vend = (c.pedidos?.profiles?.full_name ?? '').toLowerCase()
      const pedNum = (c.pedidos?.numero ?? '').toLowerCase()
      const hit =
        numeroPad.includes(q) ||
        numeroSimple.includes(q) ||
        cliNombre.includes(q) ||
        cliDoc.includes(q) ||
        vend.includes(q) ||
        pedNum.includes(q)
      if (!hit) return false
    }
    return true
  })

  function toggleSeleccion(id: string) {
    setSeleccionados((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  /**
   * Los comprobantes facturados hoy, con la fecha de Perú.
   *
   * Se miran por cuándo se emitieron y no por la fecha que llevan impresa:
   * esa la hereda del despacho del pedido, así que lo que se factura hoy para
   * repartir mañana sale con la fecha de mañana. Medido sobre los 203
   * comprobantes del sistema: en 197 la fecha impresa no es el día en que se
   * facturaron, y los 42 de hoy llevan todos la fecha de mañana. Filtrar por
   * la fecha impresa habría dejado la lista del día vacía.
   *
   * El día se calcula en hora de Lima y no en la de la computadora: con la
   * hora del navegador, pasadas las 7 de la tarde el sistema ya estaría en el
   * día siguiente.
   */
  const hoy = hoyLima()
  const comprobantesDeHoy = comprobantesFiltrados.filter(
    (c: any) => c.created_at && fechaLima(c.created_at) === hoy,
  )
  /**
   * Marca los comprobantes del día.
   *
   * Antes marcaba todos los que hubiera en pantalla, que son todos los
   * emitidos desde que arrancó el sistema: apretarlo por error mandaba a
   * imprimir cientos de comprobantes viejos. Lo que se reimprime a diario es
   * lo del día.
   */
  function seleccionarTodos() {
    setSeleccionados(new Set(comprobantesFiltrados.map((c: any) => c.id)))
  }
  function seleccionarHoy() {
    setSeleccionados(new Set(comprobantesDeHoy.map((c: any) => c.id)))
  }
  function limpiarSeleccion() {
    setSeleccionados(new Set())
  }
  function imprimirLote(formato: 'a4' | 'ticket') {
    if (seleccionados.size === 0) {
      toast.error('Sin comprobantes seleccionados', { description: 'Marca al menos uno para imprimir en lote.' })
      return
    }
    const ids = Array.from(seleccionados).join(',')
    window.open(`/comprobante/imprimir-lote?ids=${ids}&formato=${formato}`, '_blank')
  }

  async function abrirEditar(comp: any) {
    if (!puedeEditar) {
      toast.error('Sin permisos', { description: 'Solo administrador, gerente o facturador pueden editar comprobantes.' })
      return
    }
    if (comp.enviado_sunat) {
      toast.error('Bloqueado', { description: 'El comprobante ya fue enviado a SUNAT y no puede editarse.' })
      return
    }
    // SUNAT puede tenerlo en su cola: la base no deja editarlo (migración 142).
    if (comp.sunat_estado === 'en_proceso') {
      toast.error('En proceso en SUNAT', { description: 'SUNAT todavía no respondió por este comprobante y se reintenta solo. No se puede editar hasta que responda.' })
      return
    }
    setEditComp(comp)
    setEditNota('')
    setEditarOpen(true)
    cargarVendedorComprobante(comp)
    // Cargar items + historial
    const [{ data: items }, { data: hist }] = await Promise.all([
      supabase.from('comprobantes_items')
        .select('id, descripcion, cantidad, precio_unitario, subtotal, igv_porcentaje, productos(codigo, nombre)')
        .eq('comprobante_id', comp.id)
        .order('id'),
      (supabase as any).from('comprobantes_ediciones')
        .select('id, usuario_nombre, usuario_rol, campo, valor_anterior, valor_nuevo, item_descripcion, nota, created_at')
        .eq('comprobante_id', comp.id)
        .order('created_at', { ascending: false }),
    ])
    setEditItems((items ?? []).map((it: any) => ({ ...it, _cantidad: String(it.cantidad), _precio: String(it.precio_unitario) })))
    setEditHistorial(hist ?? [])
    setNuevoItem({ producto_id: '', cantidad: '', precio: '' })
    setBuscarProducto('')

    // Productos con el precio de la lista del cliente, para poder agregar uno.
    const [{ data: prods }, { data: cli }] = await Promise.all([
      (supabase as any).from('productos').select('id, codigo, nombre, descripcion').eq('activo', true).order('codigo'),
      comp.cliente_id
        ? (supabase as any).from('clientes').select('lista_precio_id').eq('id', comp.cliente_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ])
    const precios = new Map<string, number>()
    if (cli?.lista_precio_id) {
      const { data: lp } = await (supabase as any).from('lista_precio_items')
        .select('producto_id, precio').eq('lista_precio_id', cli.lista_precio_id).eq('activo', true)
      ;(lp ?? []).forEach((x: any) => precios.set(x.producto_id, Number(x.precio)))
    }
    setProductosParaAgregar(((prods ?? []) as any[]).map((pr) => ({
      id: pr.id,
      codigo: pr.codigo,
      nombre: (pr.descripcion || '').trim() || pr.nombre,
      precio: precios.get(pr.id) ?? null,
    })))
  }

  async function cargarVendedorComprobante(comp: any) {
    const pedidoId: string | null = comp.pedido_id ?? null
    setEditVendedor({ pedidoId, id: null, nombre: comp.pedidos?.profiles?.full_name ?? null })
    setVendedorElegido('')
    const [{ data: ped }, { data: vends }] = await Promise.all([
      pedidoId
        ? (supabase as any).from('pedidos').select('vendedor_id').eq('id', pedidoId).maybeSingle()
        : Promise.resolve({ data: null }),
      vendedoresOpts.length ? Promise.resolve({ data: vendedoresOpts }) : (supabase.rpc as any)('vendedores_activos'),
    ])
    const lista = (vends ?? []) as { id: string; full_name: string }[]
    if (!vendedoresOpts.length) setVendedoresOpts(lista)
    const id: string | null = ped?.vendedor_id ?? null
    setEditVendedor({ pedidoId, id, nombre: lista.find((v) => v.id === id)?.full_name ?? comp.pedidos?.profiles?.full_name ?? null })
    setVendedorElegido(id ?? '')
  }

  /** Asignar o cambiar el vendedor: se guarda en el acto y queda en el historial. */
  async function guardarVendedorComprobante() {
    if (!editComp || !editVendedor.pedidoId || !vendedorElegido || vendedorElegido === editVendedor.id) return
    setVendedorGuardando(true)
    const { data, error } = await (supabase.rpc as any)('asignar_vendedor_pedido', {
      p_pedido_id: editVendedor.pedidoId, p_vendedor_id: vendedorElegido,
    })
    if (error) {
      setVendedorGuardando(false)
      toast.error('No se pudo asignar el vendedor', { description: error.message, duration: 8000 })
      return
    }
    const nuevo = vendedoresOpts.find((v) => v.id === vendedorElegido)?.full_name ?? data?.ahora ?? null
    // Trazabilidad en cada comprobante del pedido (el vendedor es del pedido).
    const { data: { user } } = await supabase.auth.getUser()
    const [{ data: prof }, { data: comps }] = await Promise.all([
      (supabase as any).from('profiles').select('full_name').eq('id', user?.id ?? '').maybeSingle(),
      (supabase as any).from('comprobantes').select('id').eq('pedido_id', editVendedor.pedidoId),
    ])
    const filas = ((comps ?? []) as { id: string }[]).map((c) => ({
      comprobante_id: c.id,
      usuario_id: user?.id ?? null,
      usuario_nombre: prof?.full_name ?? 'Usuario',
      usuario_rol: userRole,
      campo: 'vendedor',
      valor_anterior: editVendedor.nombre,
      valor_nuevo: nuevo,
      nota: editNota.trim() || (editVendedor.id ? 'Cambio de vendedor' : 'Vendedor asignado después de emitir'),
    }))
    if (filas.length) await (supabase as any).from('comprobantes_ediciones').insert(filas)
    const { data: hist } = await (supabase as any).from('comprobantes_ediciones')
      .select('id, usuario_nombre, usuario_rol, campo, valor_anterior, valor_nuevo, item_descripcion, nota, created_at')
      .eq('comprobante_id', editComp.id).order('created_at', { ascending: false })
    setEditHistorial(hist ?? [])
    setEditVendedor({ ...editVendedor, id: vendedorElegido, nombre: nuevo })
    setVendedorGuardando(false)
    toast.success(data?.antes ? `Vendedor cambiado: ${data.antes} → ${nuevo}` : `Vendedor asignado: ${nuevo ?? ''}`, {
      description: 'Cuenta para sus cuotas, reportes y comisión. No cambia el importe ni lo que se declara a SUNAT.',
    })
    loadData()
  }

  /** Agregar una línea: se guarda en el acto, con trazabilidad, y mueve el stock. */
  async function agregarLineaComprobante() {
    if (!editComp) return
    const cantidad = parseFloat(nuevoItem.cantidad)
    const precio = parseFloat(nuevoItem.precio)
    if (!nuevoItem.producto_id || !(cantidad > 0) || !(precio >= 0)) {
      toast.error('Faltan datos', { description: 'Elegí el producto e ingresá cantidad y precio.' })
      return
    }
    setEditSaving(true)
    const { error } = await (supabase.rpc as any)('agregar_item_comprobante', {
      p_comprobante_id: editComp.id,
      p_producto_id: nuevoItem.producto_id,
      p_cantidad: cantidad,
      p_precio_unitario: precio,
      p_descripcion: null,
      p_nota: editNota.trim() || 'Producto agregado al comprobante',
    })
    if (error) {
      setEditSaving(false)
      toast.error('No se pudo agregar el producto', { description: error.message })
      return
    }
    // Cambió el importe: se firma de nuevo y hay que reimprimir.
    await firmarComprobante(editComp.id)
    const [{ data: items }, { data: compRefresh }] = await Promise.all([
      (supabase as any).from('comprobantes_items').select('*, productos(codigo, nombre)').eq('comprobante_id', editComp.id).order('id'),
      (supabase as any).from('comprobantes').select('subtotal, igv, total, editado, editado_at').eq('id', editComp.id).single(),
    ])
    setEditItems((items ?? []).map((it: any) => ({ ...it, _cantidad: String(it.cantidad), _precio: String(it.precio_unitario) })))
    if (compRefresh) setEditComp({ ...editComp, ...compRefresh })
    setNuevoItem({ producto_id: '', cantidad: '', precio: '' })
    setBuscarProducto('')
    setEditSaving(false)
    toast.success('Producto agregado', {
      description: 'Totales recalculados y stock actualizado. Hay que reimprimir el comprobante: cambió el importe.',
      duration: 10000,
    })
    loadData()
  }

  // ── Eliminar una línea del comprobante (no editar a 0, borrar de verdad)
  async function eliminarLineaComprobante(item: any) {
    if (!editComp) return
    if (editItems.length <= 1) {
      toast.error('No puedes eliminar la última línea', {
        description: 'Si quieres dejar el comprobante vacío, anúlalo completo.',
      })
      return
    }
    const desc = item.descripcion ?? item.productos?.nombre ?? 'esta línea'
    if (!confirm(`¿Eliminar "${desc}" del comprobante?\n\nEsta acción queda registrada en el historial.`)) return
    setEditSaving(true)
    const motivo = editNota.trim() || 'Producto retirado del comprobante'
    const { error } = await (supabase.rpc as any)('eliminar_item_comprobante', {
      p_item_id: item.id,
      p_motivo: motivo,
    })
    setEditSaving(false)
    if (error) {
      toast.error('No se pudo eliminar la línea', { description: error.message })
      return
    }
    /*
     * Volver a firmar: el XML guardado -y el resumen que viaja en el QR- se
     * calcularon sobre los importes viejos. El envio reconstruye el XML desde
     * la base, asi que lo declarado sale bien igual; lo que queda desfasado es
     * el papel que ya se imprimio. Por eso se firma de nuevo y se avisa.
     */
    await firmarComprobante(editComp.id)

    toast.success('Línea eliminada', {
      description: 'Totales recalculados. Hay que reimprimir el comprobante: cambió el importe.',
      duration: 10000,
    })
    // Refrescar items y comprobante
    const { data: items } = await (supabase as any)
      .from('comprobantes_items')
      .select('*, productos(codigo, nombre)')
      .eq('comprobante_id', editComp.id)
    setEditItems((items ?? []).map((it: any) => ({ ...it, _cantidad: String(it.cantidad), _precio: String(it.precio_unitario) })))
    const { data: compRefresh } = await (supabase as any)
      .from('comprobantes')
      .select('subtotal, igv, total, editado, editado_at')
      .eq('id', editComp.id)
      .single()
    if (compRefresh) setEditComp({ ...editComp, ...compRefresh })
    // Refrescar historial
    const { data: hist } = await (supabase as any)
      .from('comprobantes_ediciones')
      .select('*')
      .eq('comprobante_id', editComp.id)
      .order('created_at', { ascending: false })
    setEditHistorial(hist ?? [])
    loadData()
  }

  // ── Guía de Remisión Electrónica
  async function abrirGuia(comp: any) {
    setGuiaComp(comp)
    setGuiaCargando(true)
    // Se limpia el destino del comprobante anterior: si no, al abrir la segunda
    // guía seguía mostrando la dirección del cliente de la primera hasta que
    // respondía la consulta, y se podía emitir con el destino equivocado.
    setGuiaForm((p) => ({ ...p, punto_llegada: '' }))
    const manana = new Date(); manana.setDate(manana.getDate() + 1)

    // Cargar en paralelo: dirección real del cliente, ítems con peso,
    // flota de vehículos y conductores registrados en el sistema.
    const [cliRes, itemsRes, vehRes, condRes] = await Promise.all([
      comp.cliente_id
        ? (supabase as any)
            .from('clientes')
            .select('razon_social, direccion, ruc, dni, cliente_direcciones(direccion, es_principal, activo)')
            .eq('id', comp.cliente_id)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      (supabase as any).from('comprobantes_items')
        .select('descripcion, cantidad, productos(peso_kg, nombre)')
        .eq('comprobante_id', comp.id),
      (supabase as any).from('vehiculos').select('id, placa, descripcion, capacidad_kg').eq('activo', true).order('placa'),
      (supabase as any).from('conductores').select('id, nombre_completo, dni, licencia_numero').eq('activo', true).order('nombre_completo'),
    ])

    const cli = cliRes.data as any
    const items = ((itemsRes.data ?? []) as any[]).map((it) => ({
      descripcion: it.descripcion ?? it.productos?.nombre ?? '—',
      cantidad: Number(it.cantidad ?? 0),
      peso_unit: Number(it.productos?.peso_kg ?? 0),
      peso_total: Number(it.cantidad ?? 0) * Number(it.productos?.peso_kg ?? 0),
    }))
    const pesoTotal = items.reduce((a, it) => a + it.peso_total, 0)
    setGuiaItems(items)
    setGuiaVehiculos((vehRes.data ?? []) as any[])
    setGuiaConductores((condRes.data ?? []) as any[])

    /**
     * Punto de llegada: la DIRECCIÓN del cliente. SUNAT pide dirección; la
     * razón social ya figura en "Datos del Destinatario".
     *
     * Se mira primero la ficha del cliente y, si estuviera vacía, la dirección
     * principal de su lista de direcciones. Las dos deberían decir lo mismo,
     * pero si alguna vez se desincronizan el aviso de "no tiene dirección"
     * saldría con el dato a la vista en Maestros, que es justo lo que reportó
     * Daniel.
     */
    const principal = (cli?.cliente_direcciones ?? [])
      .find((d: any) => d.es_principal && d.activo !== false)
    const llegada = (cli?.direccion?.trim() || principal?.direccion?.trim() || '')

    setGuiaForm({
      fecha_inicio_traslado: manana.toISOString().slice(0, 10),
      motivo_traslado: 'venta',
      motivo_descripcion: '',
      punto_partida: 'CALLE EMILIO FORERO 553-A PARA GRANDE TACNA FUNDO PARA GRANDE PARCELA 31 SUB.LT.1 TACNA - TACNA - TACNA',
      punto_llegada: llegada,
      peso_bruto: pesoTotal > 0 ? pesoTotal.toFixed(2) : '',
      vehiculo_placa: '',
      conductor_nombre: '',
      conductor_doc: '',
      conductor_licencia: '',
      modalidad: 'privado',
      transportista_razon_social: '',
      transportista_ruc: '',
    })
    setGuiaCargando(false)
    setGuiaOpen(true)
  }

  async function emitirGuia() {
    if (!guiaComp) return
    if (!guiaForm.vehiculo_placa.trim() || !guiaForm.conductor_nombre.trim() || !guiaForm.conductor_doc.trim()) {
      toast.error('Faltan datos', { description: 'Placa, nombre y documento del conductor son obligatorios.' })
      return
    }
    setGuiaSaving(true)
    // La pestaña se abre ya, en el clic: abrirla después de esperar a SUNAT
    // la haría bloquear por el navegador como ventana emergente.
    const ventana = window.open('', '_blank')
    const { data, error } = await (supabase.rpc as any)('emitir_guia_desde_comprobante', {
      p_comprobante_id: guiaComp.id,
      p_fecha_inicio_traslado: guiaForm.fecha_inicio_traslado,
      p_motivo_traslado: guiaForm.motivo_traslado,
      p_punto_partida: guiaForm.punto_partida || null,
      p_punto_llegada: guiaForm.punto_llegada || null,
      p_peso_bruto: parseFloat(guiaForm.peso_bruto) || 0,
      p_vehiculo_placa: guiaForm.vehiculo_placa,
      p_conductor_nombre: guiaForm.conductor_nombre,
      p_conductor_doc: guiaForm.conductor_doc,
      p_conductor_licencia: guiaForm.conductor_licencia || null,
      p_modalidad: guiaForm.modalidad,
      p_transportista_razon_social: guiaForm.modalidad === 'publico' ? guiaForm.transportista_razon_social : null,
      p_transportista_ruc: guiaForm.modalidad === 'publico' ? guiaForm.transportista_ruc : null,
      p_motivo_descripcion: guiaForm.motivo_descripcion || null,
    })
    if (error || !data?.id) {
      setGuiaSaving(false)
      ventana?.close()
      toast.error('No se pudo emitir', { description: error?.message ?? 'Error desconocido' })
      return
    }

    /*
     * Se declara a SUNAT en el acto. La guía electrónica tiene que estar
     * aceptada ANTES de que salga el camión: el 01/10 el control móvil paró
     * los carros y las guías no estaban en SUNAT.
     */
    const aviso = toast.loading(`Guía ${data.numero_completo} emitida. Declarando a SUNAT…`)
    try {
      const res = await fetch('/api/sunat/gre/enviar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guia_id: data.id, accion: 'enviar' }),
      })
      const r = await res.json()
      if (res.ok && r.ok) {
        toast.success(`Guía ${data.numero_completo} aceptada por SUNAT`, { id: aviso, description: 'Lista para imprimir, con el QR de SUNAT.' })
      } else if (r.estado === 'procesando') {
        toast.warning(`SUNAT está procesando la guía ${data.numero_completo}`, {
          id: aviso, duration: 12000, description: 'Consultá el resultado en Guías antes de que salga el camión.',
        })
      } else {
        toast.error(`SUNAT no aceptó la guía ${data.numero_completo}`, {
          id: aviso, duration: 20000,
          description: `${r.error ?? r.mensaje ?? 'Sin detalle'}. Corregí y volvé a declararla desde Guías.`,
        })
      }
    } catch (e) {
      toast.error('No se pudo declarar a SUNAT', {
        id: aviso, duration: 20000,
        description: `${e instanceof Error ? e.message : 'Sin conexión'}. Declarala desde Guías antes de que salga el camión.`,
      })
    }
    setGuiaSaving(false)
    setGuiaOpen(false)
    setGuiaComp(null)
    if (ventana) ventana.location.href = `/guia/${data.id}`
    else window.open(`/guia/${data.id}`, '_blank', 'noopener,noreferrer')
  }

  // ── Anulación de comprobante (mantiene correlativo, libera pedido para re-facturar)
  function abrirAnular(comp: any) {
    setAnularComp(comp)
    setAnularMotivo('')
    setAnularVentaExiste(comp.pedido_id ? null : true)
    setAnularOpen(true)
  }

  async function confirmarAnulacion() {
    if (!anularComp) return
    if (anularMotivo.trim().length < 5) {
      toast.error('Motivo muy corto', { description: 'Ingresa al menos 5 caracteres explicando el motivo de la anulación.' })
      return
    }
    if (anularVentaExiste === null) {
      toast.error('Indica qué pasa con la venta', { description: '¿Se vuelve a emitir o la venta no existió?' })
      return
    }
    setAnularSaving(true)
    const { data, error } = await (supabase.rpc as any)('anular_comprobante', {
      p_comprobante_id: anularComp.id,
      p_motivo: anularMotivo.trim(),
      p_venta_existe: anularVentaExiste,
    })
    setAnularSaving(false)
    if (error) {
      toast.error('No se pudo anular', { description: error.message })
      return
    }
    toast.success(`Comprobante ${anularComp.serie}-${String(anularComp.numero).padStart(8, '0')} anulado`, {
      description: data?.estado_pedido === 'cancelado'
        ? 'El pedido quedó cancelado y la mercadería volvió al stock: no se vuelve a facturar.'
        : 'El correlativo se conserva. El pedido vuelve a pendiente para facturarlo de nuevo.',
      duration: 10000,
    })
    setAnularOpen(false)
    setAnularComp(null)
    setAnularMotivo('')
    loadData()
  }

  // ── Cambio de cliente (reventa a otro cliente)
  async function abrirEditarCliente() {
    if (!editComp) return
    setEditClienteNombre(editComp.clientes?.razon_social ?? editComp.cliente_externo_nombre ?? '')
    setEditClienteDoc(editComp.clientes?.ruc ?? editComp.clientes?.dni ?? editComp.cliente_externo_doc ?? '')
    setEditClienteMotivo('')
    setEditClienteId(editComp.cliente_id ?? null)
    setShowClienteDropdown(false)
    setEditClienteOpen(true)
    // Cargar lista de clientes activos para autocomplete (solo una vez)
    if (clientesLista.length === 0) {
      const { data } = await supabase
        .from('clientes')
        .select('id, razon_social, ruc, dni')
        .eq('estado', 'activo')
        .order('razon_social')
      setClientesLista((data as any) ?? [])
    }
  }

  // Filtro del dropdown según búsqueda en el input nombre
  const clientesFiltrados = (() => {
    const q = editClienteNombre.trim().toLowerCase()
    if (q.length < 2) return []
    return clientesLista
      .filter((c) =>
        c.razon_social.toLowerCase().includes(q) ||
        (c.ruc ?? '').includes(q) ||
        (c.dni ?? '').includes(q),
      )
      .slice(0, 8)
  })()

  function seleccionarClienteDropdown(c: { id: string; razon_social: string; ruc: string | null; dni: string | null }) {
    setEditClienteId(c.id)
    setEditClienteNombre(c.razon_social)
    setEditClienteDoc(c.ruc ?? c.dni ?? '')
    setShowClienteDropdown(false)
  }

  async function confirmarEditarCliente() {
    if (!editComp) return
    if (editClienteNombre.trim().length < 3) {
      toast.error('Nombre/razón social muy corta')
      return
    }
    setEditSaving(true)
    // Si el usuario seleccionó del dropdown, pasamos cliente_id; sino, lo
    // guardamos como cliente externo (texto libre) para casos no registrados.
    const { error } = await (supabase.rpc as any)('editar_cliente_comprobante', {
      p_comprobante_id: editComp.id,
      p_cliente_id: editClienteId,
      p_cliente_externo_nombre: editClienteId ? null : editClienteNombre.trim(),
      p_cliente_externo_doc: editClienteId ? null : (editClienteDoc.trim() || null),
      p_motivo: editClienteMotivo.trim() || 'Reventa / cambio de cliente',
    })
    setEditSaving(false)
    if (error) {
      toast.error('No se pudo cambiar el cliente', { description: error.message })
      return
    }
    toast.success('Cliente del comprobante actualizado')
    setEditClienteOpen(false)
    // Recargar el comprobante para reflejar el cliente nuevo
    const { data: refresh } = await (supabase as any)
      .from('comprobantes')
      .select(`*, clientes(razon_social, ruc, dni), pedidos(vendedor_id)`)
      .eq('id', editComp.id)
      .single()
    if (refresh) abrirEditar(refresh)
    loadData()
  }

  async function guardarEdicion() {
    if (!editComp) return
    setEditSaving(true)
    try {
      let cambios = 0
      for (const it of editItems) {
        const cantNueva = parseFloat(it._cantidad)
        const precioNueva = parseFloat(it._precio)
        const descNueva = (it.descripcion ?? '').trim()
        if (isNaN(cantNueva) || cantNueva <= 0 || isNaN(precioNueva) || precioNueva < 0 || !descNueva) {
          throw new Error(`Item "${it.descripcion}": cantidad y precio deben ser válidos, descripción no puede estar vacía.`)
        }
        const cambioCant = Number(it.cantidad) !== cantNueva
        const cambioPrecio = Number(it.precio_unitario) !== precioNueva
        const cambioDesc = it.descripcion !== descNueva
        if (!cambioCant && !cambioPrecio && !cambioDesc) continue
        const { error } = await (supabase.rpc as any)('editar_comprobante_item', {
          p_item_id: it.id,
          p_descripcion: descNueva,
          p_cantidad: cantNueva,
          p_precio_unitario: precioNueva,
          p_nota: editNota.trim() || null,
        })
        if (error) throw new Error(error.message)
        cambios++
      }
      if (cambios === 0) {
        // Si solo hubo eliminaciones (que se aplican al instante via la RPC
        // eliminar_item_comprobante), el comprobante YA está actualizado.
        // editComp.editado se setea al eliminar — usamos eso como pista.
        if (editComp?.editado) {
          toast.success('Comprobante actualizado', {
            description: 'Los cambios ya se aplicaron y los totales se recalcularon. '
              + 'Hay que reimprimir el comprobante.',
            duration: 10000,
          })
          setEditarOpen(false)
          loadData()
        } else {
          toast.info('Sin cambios', { description: 'No modificaste ningún campo.' })
        }
      } else {
        // Igual que al eliminar una linea: cambio el importe, cambia la firma,
        // y el papel impreso queda viejo.
        await firmarComprobante(editComp.id)

        toast.success(`Comprobante actualizado`, {
          description: `${cambios} línea${cambios === 1 ? '' : 's'} modificada${cambios === 1 ? '' : 's'}. `
            + 'Hay que reimprimirlo: cambió el importe.',
          duration: 10000,
        })
        setEditarOpen(false)
        loadData()
      }
    } catch (err: any) {
      toast.error('No se pudo guardar', { description: err?.message ?? 'Error desconocido' })
    } finally {
      setEditSaving(false)
    }
  }

  const handleFacturar = (pedido: any) => {
    setPedidoSeleccionado(pedido)
    const cliente = pedido.clientes ?? {}
    // Usar tipo_comprobante_preferido del cliente, con fallback a regla SUNAT
    const tipo = cliente.tipo_comprobante_preferido ?? tipoComprobanteSugerido(cliente)
    setTipoComprobante(tipo)
    setSerie(serieDeTipoComprobante(tipo))
    setFacturarDialog(true)
  }

  // Determinar tipo de comprobante de un pedido (regla SUNAT + preferencia del cliente)
  /**
   * Corregir la fecha de despacho de un comprobante ya emitido.
   *
   * Daniel lo pidio con un caso concreto: un preventista cargo dos pedidos con
   * fecha del mismo dia en vez del dia siguiente, se facturaron asi y recien
   * se repartieron al otro dia. Como Movimientos del dia agrupa por fecha de
   * despacho, esa mercaderia quedaba contada el dia equivocado y no habia
   * forma de arreglarlo salvo anular y rehacer.
   *
   * Se corrige el dato operativo -cuando sale la mercaderia-. La fecha de
   * EMISION no se toca: es la legal, la que esta impresa y la que va a SUNAT.
   *
   * Las reglas las pone el servidor: solo administrador o gerente, solo si el
   * comprobante no fue declarado, y siempre con una explicacion que queda en
   * la bitacora.
   */
  const corregirFechaDespacho = async (c: any) => {
    const actual = c.fecha_despacho ?? c.fecha_emision
    const nueva = window.prompt(
      `Corregir la fecha de ${c.serie}-${c.numero}\n\n`
      + `Es el dia en que sale la mercaderia, y es tambien la fecha de\n`
      + `emision del comprobante: son la misma.\n\n`
      + `Al cambiarla se vuelve a firmar y HAY QUE REIMPRIMIRLO,\n`
      + `porque cambia el QR.\n\n`
      + `Formato: AAAA-MM-DD`,
      actual,
    )
    if (!nueva || nueva === actual) return

    if (!/^\d{4}-\d{2}-\d{2}$/.test(nueva)) {
      toast.error('Fecha invalida', { description: 'Tiene que ser AAAA-MM-DD, por ejemplo 2026-09-05.' })
      return
    }

    const motivo = window.prompt('¿Por que se corrige? Queda registrado.', '')
    if (!motivo || motivo.trim().length < 5) {
      toast.error('Falta la explicacion', { description: 'Escribi al menos cinco caracteres.' })
      return
    }

    setSaving(true)
    const { data, error } = await (supabase.rpc as any)('corregir_fecha_despacho_comprobante', {
      p_comprobante_id: c.id,
      p_fecha_despacho: nueva,
      p_motivo: motivo.trim(),
    })
    setSaving(false)

    if (error) {
      toast.error('No se pudo corregir', { description: error.message, duration: 9000 })
      return
    }
    /*
     * Volver a firmar. El QR lleva el resumen de la firma, la firma se calcula
     * sobre un XML que incluye la fecha, y la fecha acaba de cambiar: el XML
     * guardado quedo viejo. Sin esto, el dia del envio se declararia una cosa
     * y el papel impreso diria otra.
     */
    await firmarComprobante(c.id)

    toast.success(`${data?.comprobante ?? ''} corregido`, {
      description: `Ahora es del ${formatDate(data?.nueva)}, antes ${formatDate(data?.anterior)}. `
        + 'Hay que reimprimirlo: cambio el QR.',
      duration: 12000,
    })
    loadData()
  }

  const tipoPedido = (pedido: any): 'factura' | 'boleta' | 'nota_pedido_interna' => {
    const cli = pedido.clientes ?? {}
    const t = cli.tipo_comprobante_preferido ?? tipoComprobanteSugerido(cli)
    if (t === 'factura') return 'factura'
    if (t === 'nota_pedido_interna') return 'nota_pedido_interna'
    return 'boleta'
  }

  // Función reutilizable: emite UN comprobante para UN pedido vía RPC atómica.
  // La RPC valida que el pedido tenga items y hace todo en una transacción
  // (cabecera + items snapshot + cambio de estado). Si falla, rollback completo.
  // Esto elimina el bug histórico de comprobantes con monto pero sin detalle.
  const emitirComprobantePedido = async (pedido: any, tipo: 'factura' | 'boleta' | 'nota_pedido_interna') => {
    // 1) El número lo asigna la RPC, dentro de su transacción: si la emisión
    //    falla, el correlativo vuelve atrás y la serie no queda con un salto
    //    (migración 116). Antes se pedía aparte y un fallo lo dejaba gastado.

    // 2) Totales
    const pedSubtotal = Number(pedido.subtotal ?? 0)
    const pedIgv = Number(pedido.igv ?? 0)
    const pedTotal = Number(pedido.total ?? 0)
    const incluirIgv = pedido.incluir_igv !== false || tipo !== 'nota_pedido_interna'
    const igvCalc = pedIgv > 0 ? pedIgv
      : (incluirIgv ? pedTotal - pedTotal / factorIgv(igvPct) : 0)
    const subtotalCalc = pedIgv > 0 ? pedSubtotal : (incluirIgv ? pedTotal - igvCalc : pedTotal)

    // 3) Usuario actual (para facturador_id)
    const { data: { user } } = await supabase.auth.getUser()

    // 4) Llamar RPC atómica
    const { data: result, error: rpcError } = await (supabase.rpc as any)('emitir_comprobante_atomico', {
      p_pedido_id: pedido.id,
      p_tipo: tipo,
      p_serie: null,
      p_numero: null,
      // La fecha de emision es la del reparto: es el dia en que se entrega la
      // mercaderia y el que manda el art. 5 del Reglamento de Comprobantes.
      p_fecha_emision: fechaEmisionComprobante(pedido.fecha_despacho),
      p_subtotal: subtotalCalc,
      p_igv: igvCalc,
      p_total: pedTotal > 0 ? pedTotal : subtotalCalc + igvCalc,
      p_facturador_id: user?.id ?? null,
    })
    if (rpcError) throw new Error(rpcError.message)
    if (!result?.id) throw new Error('La emisión no devolvió un comprobante válido.')

    await firmarComprobante(result.id as string)

    return { id: result.id, label: `${result.serie}-${result.numero}` }
  }

  // Emisión MASIVA por tipo
  const emitirLote = async (tipo: 'factura' | 'boleta' | 'nota_pedido_interna') => {
    const pedidosDelTipo = pedidosPendientes.filter((p) => tipoPedido(p) === tipo)
    if (pedidosDelTipo.length === 0) return

    const tipoLabel = tipo === 'factura' ? 'facturas' : tipo === 'boleta' ? 'boletas' : 'documentos internos'
    if (!confirm(`¿Emitir ${pedidosDelTipo.length} ${tipoLabel} en lote? El correlativo se asignará automáticamente a cada una.`)) return

    setEmisionLoteActiva(tipo)
    setProgresoLote({ actual: 0, total: pedidosDelTipo.length, exitosos: 0, fallos: 0 })

    let exitosos = 0
    let fallos = 0
    const errores: string[] = []

    for (let i = 0; i < pedidosDelTipo.length; i++) {
      const p = pedidosDelTipo[i]
      try {
        await emitirComprobantePedido(p, tipo)
        exitosos++
      } catch (err: any) {
        fallos++
        errores.push(`${p.numero}: ${err?.message ?? 'desconocido'}`)
      }
      setProgresoLote({ actual: i + 1, total: pedidosDelTipo.length, exitosos, fallos })
    }

    setEmisionLoteActiva(null)
    if (fallos === 0) {
      toast.success(`${exitosos} ${tipoLabel} emitidos correctamente`)
    } else {
      toast.warning(`Lote terminado: ${exitosos} emitidos, ${fallos} con error`, {
        description: errores.slice(0, 3).join(' · ') + (errores.length > 3 ? ` y ${errores.length - 3} más` : ''),
        duration: 8000,
      })
    }
    setTimeout(() => setProgresoLote(null), 5000)
    loadData()
  }

  const confirmarFacturacion = async () => {
    if (!pedidoSeleccionado) return
    setSaving(true)

    // El número lo asigna la RPC, en la misma transacción que crea el
    // comprobante: si algo falla no se gasta (migración 116).

    // Respetar incluir_igv del pedido. Si el pedido ya tiene IGV calculado, usarlo directamente.
    const pedSubtotal = Number(pedidoSeleccionado.subtotal ?? 0)
    const pedIgv = Number(pedidoSeleccionado.igv ?? 0)
    const pedTotal = Number(pedidoSeleccionado.total ?? 0)
    const incluirIgv = pedidoSeleccionado.incluir_igv !== false || tipoComprobante !== 'nota_pedido_interna'
    // Si el pedido no tiene igv pero incluir_igv=true, calcular a partir del total (legacy)
    const igvCalc = pedIgv > 0 ? pedIgv
      : (incluirIgv ? pedTotal - pedTotal / factorIgv(igvPct) : 0)
    const subtotalCalc = pedIgv > 0 ? pedSubtotal : (incluirIgv ? pedTotal - igvCalc : pedTotal)

    // Usar RPC atómica: cabecera + items + cambio estado en una transacción
    const { data: { user } } = await supabase.auth.getUser()
    const { data: result, error: rpcError } = await (supabase.rpc as any)('emitir_comprobante_atomico', {
      p_pedido_id: pedidoSeleccionado.id,
      p_tipo: tipoComprobante,
      p_serie: null,
      p_numero: null,
      // La fecha de emision es la del reparto: es el dia en que se entrega la
      // mercaderia y el que manda el art. 5 del Reglamento de Comprobantes.
      p_fecha_emision: fechaEmisionComprobante(pedidoSeleccionado.fecha_despacho),
      p_subtotal: subtotalCalc,
      p_igv: igvCalc,
      p_total: pedTotal > 0 ? pedTotal : subtotalCalc + igvCalc,
      p_facturador_id: user?.id ?? null,
    })

    setSaving(false)
    if (rpcError || !result?.id) {
      toast.error('Error al emitir comprobante', { description: rpcError?.message ?? 'No se generó el comprobante' })
      return
    }
    setFacturarDialog(false)
    const compInsertado = { id: result.id as string }
    await firmarComprobante(compInsertado.id)

    const label = `${result.serie}-${result.numero}`
    const totalFmt = (pedTotal > 0 ? pedTotal : subtotalCalc + igvCalc).toLocaleString('es-PE', { style: 'currency', currency: 'PEN' })
    // Calcular fecha de vencimiento (si el cliente tiene credito_dias)
    const creditoDias = (pedidoSeleccionado.clientes as any)?.credito_dias ?? 0
    const vence = (() => {
      const d = new Date()
      d.setDate(d.getDate() + Number(creditoDias))
      return d.toLocaleDateString('es-PE', { day: '2-digit', month: '2-digit', year: 'numeric' })
    })()
    const mensaje = `✅ ${label} emitido · ${totalFmt} agregado a cobranzas del cliente${creditoDias > 0 ? ` · Vence el ${vence}` : ''}`
    setSuccessMsg(mensaje)
    setComprobanteEmitidoId(compInsertado?.id ?? null)
    setComprobanteEmitidoLabel(label)
    toast.success('Comprobante emitido · Cuenta por cobrar generada', { description: mensaje, duration: 6000 })
    setTimeout(() => { setSuccessMsg(''); setComprobanteEmitidoId(null) }, 10000)
    loadData()
  }

  const updateSerie = (tipo: string) => {
    setTipoComprobante(tipo)
    setSerie(tipo === 'factura' ? 'F002' : tipo === 'boleta' ? 'B002' : 'T001')
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Facturación</h1>
          <p className="text-sm text-gray-500 mt-0.5">Emisión de comprobantes electrónicos</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-lg px-3 py-1.5"
            title={tipoCambioFecha ? `Tipo de cambio del ${formatDate(tipoCambioFecha)}` : 'Sin tipo de cambio registrado'}>
            <DollarSign className="w-4 h-4 text-blue-500" />
            <span className="text-sm text-blue-700 font-medium">
              T/C: {tipoCambio != null ? `S/ ${tipoCambio.toFixed(3)}` : '—'}
            </span>
            {tipoCambioFecha && (
              <span className="text-[10px] text-blue-500/70 font-mono">
                {formatDate(tipoCambioFecha)}
              </span>
            )}
          </div>
          <Link href="/facturacion/guias">
            <Button variant="outline" className="gap-2">
              <Truck className="w-4 h-4" /> Guías
            </Button>
          </Link>
          <Link href="/facturacion/sunat">
            <Button variant="outline" className="gap-2 border-emerald-300 text-emerald-800 hover:bg-emerald-50">
              <ShieldCheck className="w-4 h-4" /> Estado SUNAT
            </Button>
          </Link>
          <Button
            onClick={() => setVentaDirectaOpen(true)}
            className="bg-[#FBE600] hover:bg-[#E5D100] text-black font-semibold gap-2"
          >
            <Receipt className="w-4 h-4" /> Venta Directa
          </Button>
        </div>
      </div>

      <VentaDirectaDialog
        open={ventaDirectaOpen}
        onOpenChange={setVentaDirectaOpen}
        onCreated={loadData}
      />

      <NotaCreditoDialog
        open={ncOpen}
        onOpenChange={setNcOpen}
        comprobanteId={ncCompId}
        onCreated={loadData}
      />

      {successMsg && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-green-50 border border-green-200 rounded-xl px-4 py-3">
          <div className="flex items-center gap-3">
            <CheckCircle className="w-5 h-5 text-green-500 flex-shrink-0" />
            <p className="text-sm text-green-800 font-medium">{successMsg}</p>
          </div>
          {comprobanteEmitidoId && (
            <Link
              href={`/comprobante/${comprobanteEmitidoId}`}
              target="_blank"
              className="inline-flex items-center gap-1.5 bg-white border border-green-300 text-green-700 hover:bg-green-100 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors shrink-0"
            >
              <Eye className="w-3.5 h-3.5" />
              Ver {comprobanteEmitidoLabel}
              <ExternalLink className="w-3 h-3 opacity-60" />
            </Link>
          )}
        </div>
      )}

      <Tabs defaultValue="pendientes">
        <TabsList className="bg-gray-100 p-1 rounded-xl">
          <TabsTrigger value="pendientes" className="rounded-lg text-sm data-[state=active]:bg-white data-[state=active]:shadow-sm">
            Pedidos Pendientes
            {pedidosPendientes.length > 0 && (
              <span className="ml-2 bg-yellow-400 text-yellow-900 text-xs font-bold px-1.5 py-0.5 rounded-full">
                {pedidosPendientes.length}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="emitidos" className="rounded-lg text-sm data-[state=active]:bg-white data-[state=active]:shadow-sm">
            Comprobantes Emitidos
          </TabsTrigger>
        </TabsList>

        <TabsContent value="pendientes" className="mt-4 space-y-4">
          {/* Botones de emisión masiva por tipo */}
          {(() => {
            const facturas = pedidosPendientes.filter((p) => tipoPedido(p) === 'factura')
            const boletas = pedidosPendientes.filter((p) => tipoPedido(p) === 'boleta')
            const internos = pedidosPendientes.filter((p) => tipoPedido(p) === 'nota_pedido_interna')
            if (pedidosPendientes.length === 0) return null

            return (
              <Card className="border-blue-200 bg-blue-50/40 shadow-sm">
                <CardContent className="p-4">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <h3 className="text-sm font-bold text-blue-900">📦 Emisión masiva por tipo</h3>
                      <p className="text-xs text-blue-700 mt-0.5">
                        Procesa todos los pedidos del tipo seleccionado en lote. El correlativo se asigna automáticamente y de forma secuencial a cada uno.
                      </p>
                    </div>
                    {progresoLote && (
                      <div className="text-xs text-blue-800 bg-white border border-blue-200 rounded px-3 py-1.5">
                        <strong>{progresoLote.actual}</strong> / {progresoLote.total} ·
                        ✅ {progresoLote.exitosos} ·
                        {progresoLote.fallos > 0 && <span className="text-red-600"> ❌ {progresoLote.fallos}</span>}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2 mt-3">
                    <Button
                      onClick={() => emitirLote('factura')}
                      disabled={facturas.length === 0 || !!emisionLoteActiva}
                      className="bg-purple-600 hover:bg-purple-700 text-white font-semibold gap-2"
                      size="sm"
                    >
                      {emisionLoteActiva === 'factura' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                      Emitir {facturas.length} {facturas.length === 1 ? 'factura' : 'facturas'}
                    </Button>
                    <Button
                      onClick={() => emitirLote('boleta')}
                      disabled={boletas.length === 0 || !!emisionLoteActiva}
                      className="bg-green-600 hover:bg-green-700 text-white font-semibold gap-2"
                      size="sm"
                    >
                      {emisionLoteActiva === 'boleta' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                      Emitir {boletas.length} {boletas.length === 1 ? 'boleta' : 'boletas'}
                    </Button>
                    <Button
                      onClick={() => emitirLote('nota_pedido_interna')}
                      disabled={internos.length === 0 || !!emisionLoteActiva}
                      className="bg-gray-600 hover:bg-gray-700 text-white font-semibold gap-2"
                      size="sm"
                    >
                      {emisionLoteActiva === 'nota_pedido_interna' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                      Emitir {internos.length} {internos.length === 1 ? 'doc. interno' : 'docs. internos'}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })()}

          <Card className="border-gray-200 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-semibold text-gray-800">
                Pedidos listos para facturar ({pedidosPendientes.length})
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {loading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 className="w-6 h-6 text-green-600 animate-spin" />
                </div>
              ) : pedidosPendientes.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-gray-400">
                  <CheckCircle className="w-10 h-10 mb-3 text-green-300" />
                  <p className="text-sm">No hay pedidos pendientes de facturar</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="border-b border-gray-100 bg-gray-50/50">
                      <tr>
                        {['N°', 'Tipo', 'Cliente', 'RUC / DNI', 'F. Pedido', 'F. Despacho', 'Total', 'Acción'].map((h) => (
                          <th key={h} className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase tracking-wide">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {pedidosPendientes.map((pedido) => {
                        const t = tipoPedido(pedido)
                        const tipoCfg = t === 'factura'
                          ? { label: 'Factura', cls: 'bg-purple-50 text-purple-700 border-purple-200' }
                          : t === 'boleta'
                            ? { label: 'Boleta', cls: 'bg-green-50 text-green-700 border-green-200' }
                            : { label: 'Doc. Interno', cls: 'bg-gray-100 text-gray-700 border-gray-200' }
                        return (
                        <tr key={pedido.id} className="hover:bg-gray-50/50 transition-colors">
                          <td className="py-3 px-4 font-mono text-xs text-gray-600">{pedido.numero}</td>
                          <td className="py-3 px-4">
                            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium border ${tipoCfg.cls}`}>
                              {tipoCfg.label}
                            </span>
                          </td>
                          <td className="py-3 px-4 font-medium text-gray-900">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>{pedido.clientes?.razon_social ?? '—'}</span>
                              {pedido.solicitud_mayorista && (
                                <span
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-orange-100 text-orange-800 border border-orange-300"
                                  title="El vendedor solicitó tratar este pedido con precios MAYORISTA. Verificar antes de facturar."
                                >
                                  🏭 SOLICITUD MAYORISTA
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-gray-500 font-mono text-xs">
                            {pedido.clientes?.ruc ?? pedido.clientes?.dni ?? '—'}
                          </td>
                          <td className="py-3 px-4 text-gray-500 text-xs">
                            {pedido.fecha_pedido ? formatDate(pedido.fecha_pedido) : formatDate(pedido.created_at)}
                          </td>
                          <td className="py-3 px-4 text-xs">
                            {pedido.fecha_despacho ? (
                              <>
                                <span className={`font-semibold ${despachoMuyAdelantado(pedido.fecha_despacho) ? 'text-red-600' : 'text-blue-700'}`}>{formatDate(pedido.fecha_despacho)}</span>
                                <AvisoFechaDespacho fecha={pedido.fecha_despacho} compacto />
                              </>
                            ) : (
                              <span className="text-gray-400">—</span>
                            )}
                          </td>
                          <td className="py-3 px-4 font-semibold text-gray-800">{formatCurrency(pedido.total ?? 0)}</td>
                          <td className="py-3 px-4">
                            <Button
                              size="sm"
                              onClick={() => handleFacturar(pedido)}
                              className="h-7 bg-[#FBE600] hover:bg-[#E5D100] text-black font-semibold text-xs gap-1"
                            >
                              <FileText className="w-3.5 h-3.5" /> Facturar
                            </Button>
                          </td>
                        </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="emitidos" className="mt-4">
          <Card className="border-gray-200 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-semibold text-gray-800 flex items-center justify-between flex-wrap gap-2">
                <span>Comprobantes Emitidos</span>
                <span className="text-xs font-normal text-gray-500">
                  {seleccionados.size > 0 ? `${seleccionados.size} seleccionado${seleccionados.size === 1 ? '' : 's'} · ` : ''}
                  {comprobantesFiltrados.length} mostrados
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {/* Barra de filtros + acciones por lote */}
              <div className="px-4 pb-3 border-b border-gray-100 space-y-2">
                {/* Contra qué servicio de SUNAT está hablando el sistema. Va
                    arriba de todo porque la peor confusión posible es creer
                    que se declaró algo que no se declaró, o al revés. */}
                <BannerSunat estado={estadoSunat} />

                {/* Búsqueda libre prominente */}
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                  <Input
                    type="text"
                    value={filtroBusqueda}
                    onChange={(e) => setFiltroBusqueda(e.target.value)}
                    placeholder="Buscar por número (F001-0000123, 98709, etc.), cliente (razón social/RUC/DNI), vendedor o N° de pedido"
                    className="h-9 text-sm pl-9 pr-10 w-full"
                  />
                  {filtroBusqueda && (
                    <button
                      onClick={() => setFiltroBusqueda('')}
                      type="button"
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 text-xs"
                      title="Limpiar búsqueda"
                    >
                      ✕
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <Label className="text-[10px] uppercase tracking-wide text-gray-500">Periodo</Label>
                    <select
                      value={periodo}
                      onChange={(e) => setPeriodo(e.target.value)}
                      disabled={buscandoGlobal}
                      className="h-8 text-xs px-2 border border-gray-300 rounded-md bg-white font-medium capitalize w-40"
                      title="Los comprobantes se guardan por mes. Elegí el periodo que querés ver."
                    >
                      {periodosDisponibles.map((per) => (
                        <option key={per} value={per}>{nombrePeriodo(per)}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label className="text-[10px] uppercase tracking-wide text-gray-500">Desde</Label>
                    <Input type="date" value={filtroDesde} onChange={(e) => setFiltroDesde(e.target.value)} className="h-8 text-xs w-36" />
                  </div>
                  <div>
                    <Label className="text-[10px] uppercase tracking-wide text-gray-500">Hasta</Label>
                    <Input type="date" value={filtroHasta} onChange={(e) => setFiltroHasta(e.target.value)} className="h-8 text-xs w-36" />
                  </div>
                  <div>
                    <Label className="text-[10px] uppercase tracking-wide text-gray-500">Tipo</Label>
                    <select
                      value={filtroTipo}
                      onChange={(e) => setFiltroTipo(e.target.value as any)}
                      className="h-8 text-xs px-2 border border-gray-300 rounded-md bg-white"
                    >
                      <option value="todos">Todos</option>
                      <option value="factura">Facturas</option>
                      <option value="boleta">Boletas</option>
                      <option value="nota_pedido_interna">Internos</option>
                    </select>
                  </div>
                  {(filtroDesde || filtroHasta || filtroTipo !== 'todos' || filtroBusqueda) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => { setFiltroDesde(''); setFiltroHasta(''); setFiltroTipo('todos'); setFiltroBusqueda('') }}
                      className="text-xs h-8 text-gray-600"
                    >
                      Limpiar filtros
                    </Button>
                  )}
                  <div className="flex-1" />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={seleccionarHoy}
                    disabled={comprobantesDeHoy.length === 0}
                    className="text-xs h-8"
                    title="Marca los comprobantes facturados hoy, sin importar la fecha de despacho que lleven impresa. Para otros días, márcalos uno por uno."
                  >
                    Seleccionar los facturados hoy ({comprobantesDeHoy.length})
                  </Button>
                {seleccionados.size > 0 && (
                  <Button variant="outline" size="sm" onClick={limpiarSeleccion} className="text-xs h-8">
                    Limpiar
                  </Button>
                )}
                <Button
                  onClick={() => imprimirLote('a4')}
                  disabled={seleccionados.size === 0}
                  size="sm"
                  className="bg-blue-600 hover:bg-blue-700 text-white text-xs h-8 gap-1"
                >
                  🖨️ Imprimir A4 ({seleccionados.size})
                </Button>
                <Button
                  onClick={() => imprimirLote('ticket')}
                  disabled={seleccionados.size === 0}
                  size="sm"
                  className="bg-gray-700 hover:bg-gray-800 text-white text-xs h-8 gap-1"
                >
                  🧾 Imprimir Tickets ({seleccionados.size})
                </Button>
                </div>
              </div>

              {/* Que se esta mirando. Con un mes por vez hay que decirlo:
                  si no, "no aparece" se confunde con "no existe". */}
              {!loading && (
                busquedaGlobal ? (
                  <div data-franja="historial" className="flex flex-wrap items-center gap-2 px-1 pb-2 text-xs text-blue-800">
                    <span className="font-medium">
                      Todo el historial · {comprobantes.length} coincidencia{comprobantes.length === 1 ? '' : 's'}
                      {filtroBusqueda ? ` para «${filtroBusqueda.trim()}»` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => loadData()}
                      className="underline underline-offset-2 hover:text-blue-950"
                    >
                      Volver a {nombrePeriodo(periodo)}
                    </button>
                  </div>
                ) : (
                  <div data-franja="periodo" className="flex flex-wrap items-center gap-2 px-1 pb-2 text-xs text-gray-500">
                    <span className="capitalize font-medium text-gray-700">{nombrePeriodo(periodo)}</span>
                    <span>·</span>
                    <span>
                      {comprobantes.length} comprobante{comprobantes.length === 1 ? '' : 's'} en el periodo
                      {comprobantesFiltrados.length !== comprobantes.length
                        ? ` · ${comprobantesFiltrados.length} coincide${comprobantesFiltrados.length === 1 ? '' : 'n'} con los filtros`
                        : ''}
                    </span>
                    {filtroBusqueda.trim().length >= 2 && (
                      <button
                        type="button"
                        onClick={buscarEnTodoElHistorial}
                        disabled={buscandoGlobal}
                        className="underline underline-offset-2 text-blue-700 hover:text-blue-900 disabled:opacity-50"
                      >
                        {buscandoGlobal
                          ? 'Buscando…'
                          : `Buscar «${filtroBusqueda.trim()}» en todos los periodos`}
                      </button>
                    )}
                  </div>
                )
              )}

              {loading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 className="w-6 h-6 text-green-600 animate-spin" />
                </div>
              ) : comprobantesFiltrados.length === 0 ? (
                <div className="text-center py-16 text-gray-400 text-sm">
                  {comprobantes.length === 0
                    ? `No hay comprobantes en ${nombrePeriodo(periodo)}`
                    : 'Ningún comprobante coincide con los filtros'}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="border-b border-gray-100 bg-gray-50/50">
                      <tr>
                        {/* Marca todo lo que haya en pantalla: con los filtros
                            puestos, los del rango; sin filtros, todo el historial.
                            Para lo del día está el botón de arriba. */}
                        <th className="w-10 py-3 px-3">
                          <input
                            type="checkbox"
                            checked={comprobantesFiltrados.length > 0 && seleccionados.size === comprobantesFiltrados.length}
                            onChange={() => seleccionados.size === comprobantesFiltrados.length ? limpiarSeleccion() : seleccionarTodos()}
                            className="rounded"
                            title={`Marcar los ${comprobantesFiltrados.length} comprobantes que se están viendo`}
                          />
                        </th>
                        {['Serie-Número', 'Tipo', 'Cliente', 'Vendedor', 'Fecha', 'Total', 'Estado', 'SUNAT', 'Acciones'].map((h) => (
                          <th key={h} className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase tracking-wide">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {comprobantesFiltrados.map((c) => {
                        const estadoCfg = ESTADO_SUNAT[c.estado] ?? ESTADO_SUNAT.emitido
                        const isSel = seleccionados.has(c.id)
                        return (
                          <tr key={c.id} className={`transition-colors ${isSel ? 'bg-blue-50/40' : 'hover:bg-gray-50/50'}`}>
                            <td className="py-3 px-3">
                              <input
                                type="checkbox"
                                checked={isSel}
                                onChange={() => toggleSeleccion(c.id)}
                                className="rounded"
                              />
                            </td>
                            <td className="py-3 px-4 font-mono text-xs font-semibold">
                              <Link
                                href={`/comprobante/${c.id}`}
                                target="_blank"
                                className="text-green-700 hover:text-green-800 hover:underline"
                                title="Ver / imprimir comprobante"
                              >
                                {c.serie}-{c.numero}
                              </Link>
                              {c.editado && (
                                <span
                                  className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-200"
                                  title={c.editado_at ? `Editado el ${formatDate(c.editado_at)}` : 'Comprobante editado'}
                                >
                                  ⚠ EDITADO
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-4 text-xs text-gray-600">{NOMBRE_COMPROBANTE[c.tipo] ?? c.tipo}</td>
                            <td className="py-3 px-4 text-gray-800">
                              <div className="truncate max-w-[220px]">
                                {(c.clientes as any)?.razon_social ?? (c as any).cliente_externo_nombre ?? '—'}
                              </div>
                              <div className="text-[10px] text-gray-400 font-mono">
                                {(c.clientes as any)?.ruc ?? (c.clientes as any)?.dni ?? (c as any).cliente_externo_doc ?? ''}
                              </div>
                            </td>
                            <td className="py-3 px-4 text-xs text-gray-700 truncate max-w-[140px]">
                              {(c as any).pedidos?.profiles?.full_name ?? '—'}
                            </td>
                            <td className="py-3 px-4 text-gray-500 text-xs">{formatDate(c.fecha_emision)}</td>
                            <td className="py-3 px-4 font-semibold text-gray-800">{formatCurrency(c.total ?? 0)}</td>
                            <td className="py-3 px-4">
                              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${estadoCfg.className}`}>
                                {estadoCfg.label}
                              </span>
                            </td>
                            {/* Estado ante SUNAT: es distinto del estado del
                                comprobante en el ERP. Uno puede estar emitido
                                y todavia sin declarar. */}
                            <td className="py-3 px-4">
                              {c.estado === 'anulado'
                                ? <span className="text-[11px] text-gray-400">—</span>
                                : <ChipSunat comp={c as any} />}
                            </td>
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-1">
                                <Link
                                  href={`/comprobante/${c.id}`}
                                  target="_blank"
                                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded transition-colors"
                                  title="Ver / imprimir"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                  Ver
                                </Link>
                                {/* Mandarlo al cliente: PDF, XML y constancia por WhatsApp o correo. */}
                                {c.estado !== 'anulado' && (
                                  <EnviarDocumento
                                    compacto tipo="comprobante" id={c.id}
                                    titulo={`${NOMBRE_COMPROBANTE[c.tipo] ?? 'Comprobante'} ${c.serie}-${c.numero}`}
                                    cliente={c.clientes?.razon_social ?? c.cliente_externo_nombre ?? null}
                                    total={Number(c.total ?? 0)}
                                    telefono={c.clientes?.telefono ?? null} email={c.clientes?.email ?? null}
                                    conXml={['factura', 'boleta'].includes(c.tipo)}
                                    conCdr={!!c.enviado_sunat && c.sunat_modo === 'produccion'}
                                  />
                                )}
                                {c.estado !== 'anulado' && (
                                  <BotonDeclarar comp={c as any} estado={estadoSunat} onListo={loadData} />
                                )}
                                {/* Corregir la fecha del comprobante: la de
                                    salida y la de emision son la misma. Solo
                                    administracion y solo si no se declaro. */}
                                {puedeCorregirFecha && c.estado !== 'anulado' && !c.enviado_sunat && c.sunat_estado !== 'en_proceso' && (
                                  <button
                                    type="button"
                                    onClick={() => corregirFechaDespacho(c)}
                                    disabled={saving}
                                    title="Corregir la fecha: mueve la salida y la emision juntas, y obliga a reimprimir"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 hover:text-blue-900 hover:bg-blue-50 rounded transition-colors disabled:opacity-50"
                                  >
                                    <CalendarClock className="w-3.5 h-3.5" />
                                    Fecha salida
                                  </button>
                                )}
                                {puedeEditar && !c.enviado_sunat && c.estado !== 'anulado' && (
                                  <>
                                    {/* En proceso en SUNAT: puede estar en su cola, no se edita ni anula (142). */}
                                    {c.sunat_estado === 'en_proceso' ? (
                                      <span
                                        className="inline-flex items-center whitespace-nowrap px-2 py-1 text-[10px] font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded"
                                        title="SUNAT todavía no respondió y se reintenta solo. Hasta que responda no se puede editar ni anular."
                                      >
                                        🔒 No se edita
                                      </span>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          onClick={() => abrirEditar(c)}
                                          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-amber-700 hover:text-amber-900 hover:bg-amber-50 rounded transition-colors"
                                          title="Editar comprobante (con auditoría)"
                                        >
                                          ✏️ Editar
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => abrirAnular(c)}
                                          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-red-700 hover:text-red-900 hover:bg-red-50 rounded transition-colors"
                                          title="Anular comprobante (mantiene correlativo)"
                                        >
                                          🚫 Anular
                                        </button>
                                      </>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => abrirGuia(c)}
                                      className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-purple-700 hover:text-purple-900 hover:bg-purple-50 rounded transition-colors"
                                      title="Emitir guía de remisión electrónica para este comprobante"
                                    >
                                      📄 Guía
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => { setNcCompId(c.id); setNcOpen(true) }}
                                      className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-orange-700 hover:text-orange-900 hover:bg-orange-50 rounded transition-colors"
                                      title="Emitir Nota de Crédito para este comprobante"
                                    >
                                      ⬅️ NC
                                    </button>
                                  </>
                                )}
                                {c.estado === 'anulado' && (
                                  <span className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded">
                                    ANULADO
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Dialog Facturar */}
      <Dialog open={facturarDialog} onOpenChange={setFacturarDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Emitir Comprobante</DialogTitle>
          </DialogHeader>
          {pedidoSeleccionado && (
            <div className="space-y-4 mt-2">
              {/* Aviso de solicitud mayorista — siempre arriba del todo */}
              {pedidoSeleccionado.solicitud_mayorista && (
                <div className="bg-orange-50 border-2 border-orange-300 rounded-lg p-3 text-xs">
                  <div className="flex items-start gap-2">
                    <span className="text-lg">🏭</span>
                    <div className="flex-1">
                      <p className="font-bold text-orange-900">
                        Solicitud de precio MAYORISTA
                      </p>
                      <p className="text-orange-800 mt-1 leading-snug">
                        El vendedor solicitó tratar este pedido con precios de lista <strong>MAYORISTA</strong>,
                        aunque el cliente esté registrado normalmente en otra lista.
                      </p>
                      <p className="text-orange-700 mt-1 text-[10px] italic">
                        Verifica los precios antes de facturar. Si no apruebas, contacta al vendedor o ajusta los precios editando el pedido.
                      </p>
                    </div>
                  </div>
                </div>
              )}
              <div className="bg-gray-50 rounded-lg p-4 space-y-1.5 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500">Pedido:</span>
                  <span className="font-mono font-semibold">{pedidoSeleccionado.numero}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Cliente:</span>
                  <span className="font-medium">{pedidoSeleccionado.clientes?.razon_social}</span>
                </div>
                {(() => {
                  const stPedido = Number(pedidoSeleccionado.subtotal ?? 0)
                  const igPedido = Number(pedidoSeleccionado.igv ?? 0)
                  const tt = Number(pedidoSeleccionado.total ?? 0)
                  // Factura y boleta van a SUNAT siempre con IGV (migración 156):
                  // si el pedido vino "sin IGV", el total se toma con IGV incluido.
                  const sinIgvPedido = pedidoSeleccionado.incluir_igv === false
                  const forzado = sinIgvPedido && tipoComprobante !== 'nota_pedido_interna'
                  const incIgv = !sinIgvPedido || forzado
                  const st = forzado ? tt / 1.18 : stPedido
                  const ig = forzado ? tt - tt / 1.18 : igPedido
                  return (
                    <>
                      <div className="border-t border-gray-200 pt-1.5 mt-1.5" />
                      <div className="flex justify-between text-xs text-gray-600">
                        <span>Subtotal</span><span className="font-mono">{formatCurrency(st > 0 ? st : tt / (incIgv ? 1.18 : 1))}</span>
                      </div>
                      <div className="flex justify-between text-xs text-gray-600">
                        <span>IGV (18%) {!incIgv && <span className="text-amber-600">· desactivado</span>}</span>
                        <span className="font-mono">{formatCurrency(ig > 0 ? ig : (incIgv ? tt - tt / 1.18 : 0))}</span>
                      </div>
                      <div className="flex justify-between border-t border-gray-200 pt-1.5 mt-1">
                        <span className="font-semibold">Total:</span>
                        <span className="font-bold text-green-600">{formatCurrency(tt)}</span>
                      </div>
                      {forzado && (
                        <p className="text-[11px] text-blue-700 bg-blue-50 border border-blue-200 rounded px-2 py-1 mt-1" data-igv-forzado>
                          El pedido se registró &ldquo;sin IGV&rdquo;, pero una {tipoComprobante === 'factura' ? 'factura' : 'boleta'} va a SUNAT siempre con IGV:
                          se emite con el IGV incluido en el mismo total.
                        </p>
                      )}
                    </>
                  )
                })()}
              </div>

              <div>
                <Label>Tipo de Comprobante</Label>
                <Select value={tipoComprobante} onValueChange={updateSerie}>
                  <SelectTrigger className="mt-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="factura" disabled={!puedeEmitirFactura(pedidoSeleccionado.clientes ?? {})}>
                      Factura {!puedeEmitirFactura(pedidoSeleccionado.clientes ?? {}) && '(cliente sin RUC)'}
                    </SelectItem>
                    <SelectItem value="boleta">Boleta de Venta</SelectItem>
                    <SelectItem value="nota_pedido_interna">Documento Interno</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-gray-400 mt-1">
                  Preseleccionado según el comprobante preferido del cliente.
                </p>
              </div>

              {/* La serie y el número los asigna la base al emitir (migración 116):
                  este casillero mostraba una serie que no se usaba (B001). */}
              <p className="text-xs text-gray-500" data-serie-auto>
                La serie y el número los asigna el sistema al emitir.
              </p>

              {/* Despacho muy adelantado (caso B002-2895): el comprobante saldría
                  con la fecha de hoy. Se avisa; corregirla es en Pedidos. */}
              <AvisoFechaDespacho fecha={pedidoSeleccionado?.fecha_despacho} />

              <div className="flex items-center gap-2 bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2">
                <AlertCircle className="w-4 h-4 text-yellow-500 flex-shrink-0" />
                <p className="text-xs text-yellow-700">
                  El comprobante se emitirá y el pedido pasará a estado &quot;Facturado&quot;.
                </p>
              </div>

              <div className="flex justify-end gap-3 pt-2">
                <Button variant="outline" onClick={() => setFacturarDialog(false)}>Cancelar</Button>
                <Button
                  onClick={confirmarFacturacion}
                  disabled={saving}
                  className="bg-[#FBE600] hover:bg-[#E5D100] text-black font-semibold gap-2"
                >
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  Confirmar y Emitir
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Editar comprobante con trazabilidad */}
      <Dialog open={editarOpen} onOpenChange={(o) => { if (!editSaving) setEditarOpen(o) }}>
        <DialogContent className="max-w-3xl max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-700">
              ✏️ Editar comprobante {editComp?.serie}-{editComp?.numero}
              {editComp?.editado && (
                <span className="text-[10px] bg-amber-100 text-amber-800 border border-amber-200 px-1.5 py-0.5 rounded font-bold">
                  YA FUE EDITADO
                </span>
              )}
            </DialogTitle>
          </DialogHeader>
          {editComp && (
            <div className="space-y-4 mt-2">
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
                <strong>Trazabilidad activa.</strong> Cada modificación queda registrada con tu nombre, fecha y los valores anteriores/nuevos.
                Solo puedes editar mientras el comprobante NO esté enviado a SUNAT.
              </div>

              {/* Cliente actual + botón cambiar cliente (caso reventa) */}
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 flex items-center justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-[10px] font-semibold text-blue-700 uppercase">Cliente del comprobante</p>
                  <p className="text-sm font-bold text-blue-900 truncate">
                    {editComp.clientes?.razon_social ?? editComp.cliente_externo_nombre ?? 'Sin cliente'}
                  </p>
                  <p className="text-[10px] text-blue-700">
                    {editComp.clientes?.ruc ?? editComp.clientes?.dni ?? editComp.cliente_externo_doc ?? '—'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={abrirEditarCliente}
                  className="px-3 py-1.5 text-xs font-bold rounded-md border border-blue-400 text-blue-700 hover:bg-blue-100 shrink-0"
                  title="Cambiar la razón social (útil cuando el cliente original devuelve y se revende a otro)"
                >
                  Cambiar cliente
                </button>
              </div>

              {/* Vendedor (vive en el pedido): asignable aunque ya se haya emitido */}
              <div className="bg-gray-50 border border-gray-200 rounded-lg p-3" data-vendedor-comprobante>
                <p className="text-[10px] font-semibold text-gray-600 uppercase">Vendedor</p>
                {editVendedor.pedidoId ? (
                  <div className="flex flex-wrap items-center gap-2 mt-1">
                    <select
                      value={vendedorElegido}
                      onChange={(e) => setVendedorElegido(e.target.value)}
                      disabled={vendedorGuardando}
                      aria-label="Vendedor del comprobante"
                      className="h-8 flex-1 min-w-[180px] max-w-xs rounded-md border border-gray-300 bg-white px-2 text-xs"
                    >
                      <option value="">{editVendedor.id ? 'Elegir vendedor…' : '— Sin vendedor asignado —'}</option>
                      {editVendedor.id && !vendedoresOpts.some((v) => v.id === editVendedor.id) && (
                        <option value={editVendedor.id}>{editVendedor.nombre ?? 'Vendedor actual'}</option>
                      )}
                      {vendedoresOpts.map((v) => <option key={v.id} value={v.id}>{v.full_name}</option>)}
                    </select>
                    <Button
                      size="sm"
                      onClick={guardarVendedorComprobante}
                      disabled={vendedorGuardando || !vendedorElegido || vendedorElegido === editVendedor.id}
                      className="h-8 bg-[#FBE600] text-black hover:bg-[#E5D100] text-xs font-semibold"
                    >
                      {vendedorGuardando ? 'Guardando…' : editVendedor.id ? 'Cambiar vendedor' : 'Asignar vendedor'}
                    </Button>
                    {!editVendedor.id && <span className="text-[11px] text-amber-700 font-semibold">Este comprobante no tiene vendedor</span>}
                  </div>
                ) : (
                  <p className="text-xs text-gray-500 mt-1">Este comprobante no viene de un pedido: no lleva vendedor.</p>
                )}
                <p className="text-[10px] text-gray-500 mt-1">
                  Se guarda al instante y queda en el historial. Cuenta para cuotas, reportes y comisión del vendedor;
                  no cambia el importe ni lo declarado a SUNAT.
                </p>
              </div>

              <div>
                <Label className="text-sm font-semibold">Líneas del comprobante</Label>
                <div className="border border-gray-200 rounded-lg overflow-hidden mt-1">
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr>
                        <th className="text-left py-2 px-3 font-semibold text-gray-600">Descripción</th>
                        <th className="text-right py-2 px-3 font-semibold text-gray-600 w-24">Cantidad</th>
                        <th className="text-right py-2 px-3 font-semibold text-gray-600 w-28">P. Unit.</th>
                        <th className="text-right py-2 px-3 font-semibold text-gray-600 w-28">Subtotal</th>
                        <th className="w-10"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {editItems.length === 0 ? (
                        <tr><td colSpan={5} className="py-4 text-center text-gray-400 italic">Sin items para editar</td></tr>
                      ) : editItems.map((it, idx) => {
                        const subtotalCalc = (parseFloat(it._cantidad) || 0) * (parseFloat(it._precio) || 0)
                        return (
                          <tr key={it.id} className="border-b border-gray-100 last:border-0">
                            <td className="py-1.5 px-2">
                              <Input
                                value={it.descripcion ?? ''}
                                onChange={(e) => setEditItems((prev) => prev.map((p, i) => i === idx ? { ...p, descripcion: e.target.value } : p))}
                                className="h-8 text-xs"
                                disabled={editSaving}
                              />
                              <div className="text-[10px] text-gray-400 mt-0.5">{(it.productos as any)?.codigo ?? '—'} · {(it.productos as any)?.nombre ?? ''}</div>
                            </td>
                            <td className="py-1.5 px-2">
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={it._cantidad}
                                onChange={(e) => setEditItems((prev) => prev.map((p, i) => i === idx ? { ...p, _cantidad: e.target.value } : p))}
                                className="h-8 text-xs text-right font-mono"
                                disabled={editSaving}
                              />
                            </td>
                            <td className="py-1.5 px-2">
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={it._precio}
                                onChange={(e) => setEditItems((prev) => prev.map((p, i) => i === idx ? { ...p, _precio: e.target.value } : p))}
                                className="h-8 text-xs text-right font-mono"
                                disabled={editSaving}
                              />
                            </td>
                            <td className="py-1.5 px-3 text-right font-mono">
                              {formatCurrency(subtotalCalc)}
                            </td>
                            <td className="py-1.5 px-1 text-center">
                              <button
                                type="button"
                                onClick={() => eliminarLineaComprobante(it)}
                                disabled={editSaving || editItems.length <= 1}
                                title={editItems.length <= 1
                                  ? 'No se puede eliminar la única línea — mejor anula el comprobante'
                                  : 'Eliminar esta línea del comprobante'}
                                className="text-red-600 hover:bg-red-50 disabled:text-gray-300 disabled:hover:bg-transparent rounded p-1 transition-colors"
                              >
                                <span className="text-base leading-none">🗑️</span>
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Agregar un producto */}
                <div className="mt-2 rounded-lg border border-dashed border-emerald-300 bg-emerald-50/50 p-2" data-agregar-producto>
                  <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-emerald-800">Agregar producto</p>
                  <div className="flex flex-wrap items-end gap-2">
                    {/* Buscador: se escribe parte del nombre o del código y se elige. */}
                    <div className="relative min-w-[260px] flex-1">
                      <Input
                        value={buscarProducto}
                        onChange={(e) => {
                          setBuscarProducto(e.target.value)
                          setListaAbierta(true)
                          // Si se cambia el texto, la elección anterior ya no vale.
                          if (nuevoItem.producto_id) setNuevoItem((n) => ({ ...n, producto_id: '' }))
                        }}
                        onFocus={() => setListaAbierta(true)}
                        onBlur={() => setTimeout(() => setListaAbierta(false), 150)}
                        placeholder="Buscar producto por nombre o código…"
                        className="h-8 text-xs"
                        disabled={editSaving}
                        data-buscar-producto
                      />
                      {listaAbierta && !nuevoItem.producto_id && (() => {
                        const palabras = buscarProducto.trim().toLowerCase().split(/\s+/).filter(Boolean)
                        const encontrados = productosParaAgregar
                          .filter((pr) => palabras.every((w) => `${pr.codigo} ${pr.nombre}`.toLowerCase().includes(w)))
                          .slice(0, 12)
                        return (
                          <div className="absolute z-50 mt-1 max-h-64 w-full overflow-y-auto rounded-md border border-gray-200 bg-white shadow-lg" data-resultados-producto>
                            {encontrados.length === 0 ? (
                              <p className="px-3 py-2 text-xs text-gray-400">Ningún producto coincide</p>
                            ) : encontrados.map((pr) => (
                              <button
                                key={pr.id}
                                type="button"
                                // onMouseDown y no onClick: el blur del buscador cierra la lista antes del clic.
                                onMouseDown={(e) => {
                                  e.preventDefault()
                                  setNuevoItem((n) => ({
                                    ...n,
                                    producto_id: pr.id,
                                    precio: pr.precio != null ? String(pr.precio) : n.precio,
                                  }))
                                  setBuscarProducto(`${pr.codigo} · ${pr.nombre}`)
                                  setListaAbierta(false)
                                }}
                                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-emerald-50"
                              >
                                <span><span className="font-mono text-gray-500">{pr.codigo}</span> · {pr.nombre}</span>
                                {pr.precio != null && <span className="shrink-0 font-mono text-gray-600">S/ {pr.precio.toFixed(2)}</span>}
                              </button>
                            ))}
                          </div>
                        )
                      })()}
                    </div>
                    <Input type="number" step="0.01" min="0" placeholder="Cantidad" value={nuevoItem.cantidad}
                      onChange={(e) => setNuevoItem((n) => ({ ...n, cantidad: e.target.value }))}
                      className="h-8 w-24 text-xs text-right font-mono" disabled={editSaving} />
                    <Input type="number" step="0.01" min="0" placeholder="P. Unit." value={nuevoItem.precio}
                      onChange={(e) => setNuevoItem((n) => ({ ...n, precio: e.target.value }))}
                      className="h-8 w-24 text-xs text-right font-mono" disabled={editSaving} />
                    <Button type="button" size="sm" onClick={agregarLineaComprobante}
                      disabled={editSaving || !nuevoItem.producto_id}
                      className="h-8 bg-emerald-600 hover:bg-emerald-700 text-white text-xs">
                      + Agregar
                    </Button>
                  </div>
                  <p className="mt-1 text-[10px] text-gray-500">
                    Se guarda al instante con trazabilidad y descuenta el stock. El precio sale de la lista del cliente; se puede cambiar.
                  </p>
                </div>

                {/* Bloque de totales en vivo */}
                {editComp && editItems.length > 0 && (() => {
                  const tieneIgv = Number(editComp.igv ?? 0) > 0 || Number(editComp.subtotal ?? 0) !== Number(editComp.total ?? 0)
                  const sumaItems = editItems.reduce((acc, it) => {
                    const c = parseFloat(it._cantidad) || 0
                    const p = parseFloat(it._precio) || 0
                    return acc + (c * p)
                  }, 0)
                  // sumaItems está CON IGV (la misma asunción que la BD)
                  const totalCalc = sumaItems
                  const igvCalc = tieneIgv ? totalCalc - (totalCalc / 1.18) : 0
                  const subtotalCalc = totalCalc - igvCalc
                  const totalOriginal = Number(editComp.total ?? 0)
                  const cambioTotal = totalCalc - totalOriginal
                  return (
                    <div className="mt-2 bg-gray-50 border border-gray-200 rounded-lg p-3 space-y-1 text-sm">
                      <div className="flex justify-between">
                        <span className="text-gray-500">Subtotal</span>
                        <span className="font-mono">{formatCurrency(subtotalCalc)}</span>
                      </div>
                      {tieneIgv && (
                        <div className="flex justify-between text-gray-600">
                          <span>IGV (18%)</span>
                          <span className="font-mono">{formatCurrency(igvCalc)}</span>
                        </div>
                      )}
                      <div className="flex justify-between border-t border-gray-200 pt-1 mt-1">
                        <span className="font-semibold text-gray-900">Total</span>
                        <span className="font-mono font-bold text-lg text-black">
                          {formatCurrency(totalCalc)}
                        </span>
                      </div>
                      {Math.abs(cambioTotal) > 0.01 && (
                        <div className={`flex justify-between text-xs pt-1 border-t border-gray-100 ${cambioTotal > 0 ? 'text-green-700' : 'text-red-700'}`}>
                          <span>Cambio vs original ({formatCurrency(totalOriginal)})</span>
                          <span className="font-mono font-semibold">
                            {cambioTotal > 0 ? '+' : ''}{formatCurrency(cambioTotal)}
                          </span>
                        </div>
                      )}
                    </div>
                  )
                })()}

                <p className="text-[10px] text-gray-500 mt-2">
                  Vista previa en vivo. Los totales se persisten al pulsar &ldquo;Guardar con trazabilidad&rdquo;.
                </p>
              </div>

              <div>
                <Label className="text-sm font-semibold">
                  Nota / motivo del cambio
                  <span className="text-gray-400 font-normal text-xs"> (opcional pero recomendado)</span>
                </Label>
                <Input
                  placeholder='Ej: "Corregir cantidad por error de digitado, cliente reportó al recibir"'
                  value={editNota}
                  onChange={(e) => setEditNota(e.target.value)}
                  className="mt-1"
                  disabled={editSaving}
                  maxLength={200}
                />
              </div>

              {/* Historial de cambios previos */}
              {editHistorial.length > 0 && (
                <div>
                  <Label className="text-sm font-semibold">Historial de modificaciones ({editHistorial.length})</Label>
                  <div className="mt-1 border border-gray-200 rounded-lg max-h-44 overflow-y-auto bg-gray-50/50">
                    {editHistorial.map((h: any) => (
                      <div key={h.id} className="px-3 py-2 border-b border-gray-100 last:border-0 text-xs">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-semibold text-gray-800">{h.usuario_nombre}</span>
                          <span className="text-[10px] text-gray-400">{new Date(h.created_at).toLocaleString('es-PE', { timeZone: 'America/Lima' })}</span>
                        </div>
                        <div className="text-gray-700 mt-0.5">
                          <span className="font-mono text-[10px] bg-gray-200 px-1 rounded">{h.campo}</span>
                          {h.item_descripcion && <span className="text-gray-500"> · {h.item_descripcion}</span>}
                          <span>: </span>
                          <span className="line-through text-red-500">{h.valor_anterior ?? '—'}</span>
                          <span className="mx-1">→</span>
                          <span className="text-green-700 font-semibold">{h.valor_nuevo ?? '—'}</span>
                        </div>
                        {h.nota && <div className="text-[10px] text-gray-500 italic mt-0.5">&ldquo;{h.nota}&rdquo;</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
                <Button variant="outline" onClick={() => setEditarOpen(false)} disabled={editSaving}>
                  Cancelar
                </Button>
                <Button
                  onClick={guardarEdicion}
                  disabled={editSaving || editItems.length === 0}
                  className="bg-amber-600 hover:bg-amber-700 text-white font-semibold gap-2"
                >
                  {editSaving && <Loader2 className="w-4 h-4 animate-spin" />}
                  Guardar con trazabilidad
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Cambiar cliente del comprobante (reventa) */}
      <Dialog open={editClienteOpen} onOpenChange={(o) => { if (!editSaving) setEditClienteOpen(o) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Cambiar cliente del comprobante</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 mt-2">
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-900">
              Útil cuando el cliente original devuelve la mercadería y se la revendes a otro.
              <strong> Solo disponible si el comprobante NO se ha enviado a SUNAT.</strong> Queda
              registrado en el historial.
            </div>
            <div className="relative">
              <Label className="text-sm font-semibold">
                Nueva razón social / Nombre *
                {editClienteId && (
                  <span className="ml-2 inline-flex items-center gap-1 text-[10px] bg-green-100 text-green-800 px-1.5 py-0.5 rounded font-bold">
                    ✓ Cliente registrado
                  </span>
                )}
              </Label>
              <Input
                value={editClienteNombre}
                onChange={(e) => {
                  setEditClienteNombre(e.target.value)
                  setEditClienteId(null) // si edita el texto, deja de ser "registrado"
                  setShowClienteDropdown(true)
                }}
                onFocus={() => setShowClienteDropdown(true)}
                onBlur={() => setTimeout(() => setShowClienteDropdown(false), 200)}
                placeholder="Escribe para buscar entre clientes guardados"
                className="mt-1"
                autoComplete="off"
              />
              {/* Dropdown de clientes filtrados */}
              {showClienteDropdown && clientesFiltrados.length > 0 && (
                <div className="absolute z-50 mt-1 left-0 right-0 bg-white border border-gray-300 rounded-lg shadow-lg max-h-56 overflow-y-auto">
                  {clientesFiltrados.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onMouseDown={(e) => { e.preventDefault(); seleccionarClienteDropdown(c) }}
                      className="w-full text-left px-3 py-2 hover:bg-blue-50 border-b border-gray-100 last:border-0"
                    >
                      <p className="text-sm font-semibold text-gray-900 truncate">{c.razon_social}</p>
                      <p className="text-[10px] text-gray-500 font-mono">
                        {c.ruc ? `RUC ${c.ruc}` : c.dni ? `DNI ${c.dni}` : 'Sin documento'}
                      </p>
                    </button>
                  ))}
                </div>
              )}
              {showClienteDropdown && editClienteNombre.trim().length >= 2 && clientesFiltrados.length === 0 && (
                <div className="absolute z-50 mt-1 left-0 right-0 bg-amber-50 border border-amber-200 rounded-lg p-2 text-[11px] text-amber-800">
                  No coincide con clientes registrados. Se guardará como cliente externo (texto libre).
                </div>
              )}
            </div>
            <div>
              <Label className="text-sm font-semibold">
                RUC o DNI
                {editClienteId && <span className="text-[10px] text-gray-400 font-normal ml-1">(auto del cliente)</span>}
              </Label>
              <Input
                value={editClienteDoc}
                onChange={(e) => setEditClienteDoc(e.target.value)}
                placeholder="11 dígitos para RUC, 8 para DNI"
                className="mt-1"
                maxLength={11}
                disabled={!!editClienteId}
              />
            </div>
            <div>
              <Label className="text-sm font-semibold">
                Motivo <span className="text-gray-400 font-normal text-xs">(opcional, recomendado)</span>
              </Label>
              <Input
                value={editClienteMotivo}
                onChange={(e) => setEditClienteMotivo(e.target.value)}
                placeholder='Ej: "Cliente original rechazó mercadería, se vendió a tercero"'
                className="mt-1"
                maxLength={200}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
              <Button variant="outline" onClick={() => setEditClienteOpen(false)} disabled={editSaving}>
                Cancelar
              </Button>
              <Button
                onClick={confirmarEditarCliente}
                disabled={editSaving || editClienteNombre.trim().length < 3}
                className="bg-blue-600 hover:bg-blue-700 text-white"
              >
                {editSaving && <Loader2 className="w-4 h-4 animate-spin mr-1" />}
                Cambiar cliente
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Dialog: Emitir Guía de Remisión */}
      <Dialog open={guiaOpen} onOpenChange={(o) => { if (!guiaSaving) setGuiaOpen(o) }}>
        <DialogContent className="max-w-2xl max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-purple-700">📄 Emitir Guía de Remisión Electrónica</DialogTitle>
          </DialogHeader>
          {guiaComp && (
            <div className="space-y-3 mt-2">
              <div className="bg-purple-50 border border-purple-200 rounded-lg p-3 text-xs text-purple-900">
                Guía para comprobante <strong className="font-mono">{guiaComp.serie}-{String(guiaComp.numero).padStart(8, '0')}</strong> ·
                Destinatario: <strong>{guiaComp.clientes?.razon_social ?? guiaComp.cliente_externo_nombre ?? '—'}</strong>
                {(guiaComp.clientes?.ruc || guiaComp.clientes?.dni) && (
                  <span className="font-mono"> · {guiaComp.clientes?.ruc ? `RUC ${guiaComp.clientes.ruc}` : `DNI ${guiaComp.clientes.dni}`}</span>
                )}
              </div>

              {/* Productos que se trasladan (heredados del comprobante) */}
              {guiaItems.length > 0 && (
                <div className="border border-gray-200 rounded-lg overflow-hidden">
                  <p className="text-[10px] font-bold text-gray-600 uppercase bg-gray-50 px-2 py-1.5 border-b border-gray-200">
                    📦 Productos que se trasladan ({guiaItems.length})
                  </p>
                  <table className="w-full text-[11px]">
                    <thead className="bg-gray-50/50 text-gray-500">
                      <tr>
                        <th className="text-left px-2 py-1">Descripción</th>
                        <th className="text-right px-2 py-1 w-16">Cant.</th>
                        <th className="text-right px-2 py-1 w-20">Peso (KG)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {guiaItems.map((it, i) => (
                        <tr key={i} className="border-t border-gray-100">
                          <td className="px-2 py-1 truncate max-w-[280px]">{it.descripcion}</td>
                          <td className="px-2 py-1 text-right font-mono">{it.cantidad}</td>
                          <td className="px-2 py-1 text-right font-mono">
                            {it.peso_total > 0 ? it.peso_total.toFixed(2) : <span className="text-amber-600" title="Producto sin peso configurado">s/p</span>}
                          </td>
                        </tr>
                      ))}
                      <tr className="border-t-2 border-gray-300 bg-gray-50 font-bold">
                        <td className="px-2 py-1" colSpan={2}>PESO BRUTO TOTAL</td>
                        <td className="px-2 py-1 text-right font-mono">
                          {guiaItems.reduce((a, it) => a + it.peso_total, 0).toFixed(2)} KG
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  {guiaItems.some((it) => it.peso_unit === 0) && (
                    <p className="text-[10px] text-amber-700 bg-amber-50 px-2 py-1">
                      ⚠ Algunos productos no tienen peso configurado (s/p) — complétalo en Maestros → Productos o ajusta el peso total manualmente.
                    </p>
                  )}
                </div>
              )}

              {/* Fechas + Motivo */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs font-semibold">Fecha inicio traslado *</Label>
                  <Input type="date"
                    value={guiaForm.fecha_inicio_traslado}
                    onChange={(e) => setGuiaForm((p) => ({ ...p, fecha_inicio_traslado: e.target.value }))}
                    className="mt-1" />
                </div>
                <div>
                  <Label className="text-xs font-semibold">Motivo del traslado *</Label>
                  <select
                    value={guiaForm.motivo_traslado}
                    onChange={(e) => setGuiaForm((p) => ({ ...p, motivo_traslado: e.target.value }))}
                    className="mt-1 w-full h-9 px-2 text-sm border border-gray-300 rounded-md bg-white"
                  >
                    <option value="venta">Venta</option>
                    <option value="compra">Compra</option>
                    <option value="traslado_entre_establecimientos">Traslado entre establecimientos</option>
                    <option value="devolucion">Devolución</option>
                    <option value="recojo_bienes">Recojo de bienes</option>
                    <option value="otros">Otros</option>
                  </select>
                </div>
              </div>

              {/* Direcciones */}
              <div>
                <Label className="text-xs font-semibold">Punto de partida *</Label>
                <Input value={guiaForm.punto_partida}
                  onChange={(e) => setGuiaForm((p) => ({ ...p, punto_partida: e.target.value }))}
                  className="mt-1 text-xs" />
                <p className="text-[10px] text-gray-500 mt-0.5">Por defecto: domicilio fiscal + establecimiento anexo AGROCAR</p>
              </div>
              <div>
                <Label className="text-xs font-semibold">Punto de llegada *</Label>
                <Input value={guiaForm.punto_llegada}
                  onChange={(e) => setGuiaForm((p) => ({ ...p, punto_llegada: e.target.value }))}
                  className="mt-1 text-xs"
                  placeholder="Dirección de entrega" />
                <p className="text-[10px] text-gray-500 mt-0.5">
                  Se llena con la dirección registrada del cliente.
                  {guiaCargando ? (
                    <span className="text-gray-400"> Cargando la dirección…</span>
                  ) : !guiaForm.punto_llegada ? (
                    <span className="text-amber-700 font-semibold"> ⚠ Este cliente no tiene dirección registrada — escríbela aquí o complétala en Maestros → Clientes.</span>
                  ) : null}
                </p>
              </div>

              {/* Modalidad + Peso */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs font-semibold">Modalidad *</Label>
                  <select
                    value={guiaForm.modalidad}
                    onChange={(e) => setGuiaForm((p) => ({ ...p, modalidad: e.target.value }))}
                    className="mt-1 w-full h-9 px-2 text-sm border border-gray-300 rounded-md bg-white"
                  >
                    <option value="privado">Privado (vehículo propio)</option>
                    <option value="publico">Público (transportista tercero)</option>
                  </select>
                </div>
                <div>
                  <Label className="text-xs font-semibold">Peso bruto total (KG)</Label>
                  <Input type="number" step="0.01"
                    value={guiaForm.peso_bruto}
                    onChange={(e) => setGuiaForm((p) => ({ ...p, peso_bruto: e.target.value }))}
                    className="mt-1" />
                </div>
              </div>

              {guiaForm.modalidad === 'publico' && (
                <div className="grid grid-cols-2 gap-3 bg-amber-50 border border-amber-200 rounded-lg p-2">
                  <div>
                    <Label className="text-xs font-semibold">Transportista (razón social) *</Label>
                    <Input value={guiaForm.transportista_razon_social}
                      onChange={(e) => setGuiaForm((p) => ({ ...p, transportista_razon_social: e.target.value }))}
                      className="mt-1 text-xs" />
                  </div>
                  <div>
                    <Label className="text-xs font-semibold">RUC transportista *</Label>
                    <Input value={guiaForm.transportista_ruc}
                      onChange={(e) => setGuiaForm((p) => ({ ...p, transportista_ruc: e.target.value }))}
                      className="mt-1 text-xs" maxLength={11} />
                  </div>
                </div>
              )}

              {/* Vehículo — selector de la flota del sistema */}
              <div className="border-t border-gray-200 pt-3">
                <p className="text-xs font-bold text-gray-700 uppercase mb-2">Datos del vehículo</p>
                <Label className="text-xs font-semibold">Elegir de mi flota</Label>
                <select
                  value=""
                  onChange={(e) => {
                    const v = guiaVehiculos.find((x) => x.id === e.target.value)
                    if (v) setGuiaForm((p) => ({ ...p, vehiculo_placa: v.placa }))
                  }}
                  className="mt-1 w-full h-9 px-2 text-sm border border-gray-300 rounded-md bg-white"
                >
                  <option value="">— Seleccionar vehículo ({guiaVehiculos.length} registrados) —</option>
                  {guiaVehiculos.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.placa} · {v.descripcion ?? ''} {v.capacidad_kg ? `(${v.capacidad_kg} kg)` : ''}
                    </option>
                  ))}
                </select>
                <Label className="text-xs font-semibold mt-2 block">Placa principal *</Label>
                <Input value={guiaForm.vehiculo_placa}
                  onChange={(e) => setGuiaForm((p) => ({ ...p, vehiculo_placa: e.target.value.toUpperCase() }))}
                  className="mt-1 font-mono uppercase"
                  placeholder="Z8J708" maxLength={10} />
                <p className="text-[10px] text-gray-500 mt-0.5">Al elegir de la flota se llena solo. También puedes escribir una placa manualmente.</p>
              </div>

              {/* Conductor — selector de conductores registrados */}
              <div className="border-t border-gray-200 pt-3">
                <p className="text-xs font-bold text-gray-700 uppercase mb-2">Datos del conductor</p>
                <Label className="text-xs font-semibold">Elegir conductor registrado</Label>
                <select
                  value=""
                  onChange={(e) => {
                    const c = guiaConductores.find((x) => x.id === e.target.value)
                    if (c) setGuiaForm((p) => ({
                      ...p,
                      conductor_nombre: (c.nombre_completo ?? '').toUpperCase(),
                      conductor_doc: c.dni ?? '',
                      conductor_licencia: (c.licencia_numero ?? '').toUpperCase(),
                    }))
                  }}
                  className="mt-1 w-full h-9 px-2 text-sm border border-gray-300 rounded-md bg-white"
                >
                  <option value="">— Seleccionar conductor ({guiaConductores.length} registrados) —</option>
                  {guiaConductores.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.nombre_completo} · DNI {c.dni} {c.licencia_numero ? `· Lic. ${c.licencia_numero}` : ''}
                    </option>
                  ))}
                </select>
                <p className="text-[10px] text-gray-500 mt-0.5 mb-2">Al elegirlo se llenan nombre, DNI y licencia. Se administran en Maestros → Conductores.</p>
                <div>
                  <Label className="text-xs font-semibold">Nombre completo *</Label>
                  <Input value={guiaForm.conductor_nombre}
                    onChange={(e) => setGuiaForm((p) => ({ ...p, conductor_nombre: e.target.value.toUpperCase() }))}
                    className="mt-1 uppercase"
                    placeholder="VALERIO AGUILAR JARRO" />
                </div>
                <div className="grid grid-cols-2 gap-3 mt-2">
                  <div>
                    <Label className="text-xs font-semibold">DNI *</Label>
                    <Input value={guiaForm.conductor_doc}
                      onChange={(e) => setGuiaForm((p) => ({ ...p, conductor_doc: e.target.value.replace(/\D/g, '') }))}
                      className="mt-1 font-mono"
                      placeholder="40389487" maxLength={8} />
                  </div>
                  <div>
                    <Label className="text-xs font-semibold">N° licencia conducir</Label>
                    <Input value={guiaForm.conductor_licencia}
                      onChange={(e) => setGuiaForm((p) => ({ ...p, conductor_licencia: e.target.value.toUpperCase() }))}
                      className="mt-1 font-mono uppercase"
                      placeholder="K40389487" />
                  </div>
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
                <Button variant="outline" onClick={() => setGuiaOpen(false)} disabled={guiaSaving}>
                  Cancelar
                </Button>
                <Button onClick={emitirGuia} disabled={guiaSaving}
                  className="bg-purple-600 hover:bg-purple-700 text-white">
                  {guiaSaving && <Loader2 className="w-4 h-4 animate-spin mr-1" />}
                  📄 Emitir guía
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dialog: Anular comprobante */}
      <Dialog open={anularOpen} onOpenChange={(o) => { if (!anularSaving) setAnularOpen(o) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-red-700">🚫 Anular comprobante</DialogTitle>
          </DialogHeader>
          {anularComp && (
            <div className="space-y-3 mt-2">
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-900">
                Vas a anular <strong className="font-mono">{anularComp.serie}-{String(anularComp.numero).padStart(8, '0')}</strong>.
                <ul className="list-disc list-inside mt-1.5 space-y-0.5">
                  <li>El correlativo se conserva (SUNAT lo exige).</li>
                  <li>El comprobante queda marcado como <strong>ANULADO</strong>.</li>
                  <li>Esta acción queda registrada con tu nombre y fecha.</li>
                </ul>
              </div>
              {anularComp.pedido_id && (
                <div className="space-y-1.5" data-anular-destino>
                  <Label className="text-sm font-semibold">¿Qué pasa con la venta? *</Label>
                  <label className={`flex items-start gap-2 rounded-lg border p-2.5 text-xs cursor-pointer ${anularVentaExiste === true ? 'border-blue-400 bg-blue-50' : 'border-gray-200'}`}>
                    <input type="radio" name="anular-destino" className="mt-0.5" checked={anularVentaExiste === true} onChange={() => setAnularVentaExiste(true)} />
                    <span><strong>Se vuelve a emitir</strong> (datos mal, o rechazado por SUNAT). El pedido vuelve a pendiente para emitirlo de nuevo; si ya tenía un cobro, pasa solo al comprobante nuevo.</span>
                  </label>
                  <label className={`flex items-start gap-2 rounded-lg border p-2.5 text-xs cursor-pointer ${anularVentaExiste === false ? 'border-red-400 bg-red-50' : 'border-gray-200'}`}>
                    <input type="radio" name="anular-destino" className="mt-0.5" checked={anularVentaExiste === false} onChange={() => setAnularVentaExiste(false)} />
                    <span><strong>La venta no existió</strong> (registrada dos veces o no entregada). El pedido se cancela y la mercadería vuelve al stock. No se puede si el comprobante ya tiene un cobro.</span>
                  </label>
                </div>
              )}
              <div>
                <Label className="text-sm font-semibold">
                  Motivo de anulación * <span className="text-gray-400 font-normal text-xs">(mín. 5 caracteres)</span>
                </Label>
                <Input
                  value={anularMotivo}
                  onChange={(e) => setAnularMotivo(e.target.value)}
                  placeholder='Ej: "Error de cantidad en línea 2", "Cliente devolvió mercadería"'
                  className="mt-1"
                  maxLength={300}
                  autoFocus
                />
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
                <Button variant="outline" onClick={() => setAnularOpen(false)} disabled={anularSaving}>
                  Cancelar
                </Button>
                <Button
                  onClick={confirmarAnulacion}
                  disabled={anularSaving || anularMotivo.trim().length < 5 || anularVentaExiste === null}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  {anularSaving && <Loader2 className="w-4 h-4 animate-spin mr-1" />}
                  Anular comprobante
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
