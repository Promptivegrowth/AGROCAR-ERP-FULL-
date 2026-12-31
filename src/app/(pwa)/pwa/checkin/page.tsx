'use client'

import { useState, useEffect, useMemo } from 'react'
import Image from 'next/image'
import { MapPin, Loader2, CheckCircle, AlertCircle, Navigation, Clock, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { filtrarClientes } from '@/lib/buscar-cliente'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { formatDate } from '@/lib/utils'
import { hoyLima } from '@/lib/fechas-pe'
import type { Cliente, GpsCheckin } from '@/types'
import LeafletMap from '@/components/maps/leaflet-map'

type TipoVisita =
  | 'inicio_jornada' | 'en_ruta' | 'entrada' | 'salida' | 'visita_sin_compra'
  | 'regreso' | 'fin_jornada'

type CategoriaCheckin = 'jornada' | 'cliente'

interface CheckinLocal extends GpsCheckin {
  cliente_nombre?: string
}

export default function CheckinPage() {
  const [userId, setUserId] = useState<string | null>(null)
  const [clientes, setClientes] = useState<Cliente[]>([])
  const [clienteSeleccionado, setClienteSeleccionado] = useState<string>('')
  const [busquedaCliente, setBusquedaCliente] = useState('')
  const [tipoVisita, setTipoVisita] = useState<TipoVisita>('entrada')
  const [coordenadas, setCoordenadas] = useState<{ lat: number; lng: number; precision: number } | null>(null)
  const [obteniendoGPS, setObteniendoGPS] = useState(false)
  const [gpsError, setGpsError] = useState<string | null>(null)
  const [enviando, setEnviando] = useState(false)
  const [mensajeExito, setMensajeExito] = useState<string | null>(null)
  const [mensajeError, setMensajeError] = useState<string | null>(null)
  const [checkinsDia, setCheckinsDia] = useState<CheckinLocal[]>([])
  const [loadingCheckins, setLoadingCheckins] = useState(false)

  const supabase = createClient()

  useEffect(() => {
    async function init() {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      setUserId(user.id)
      setLoadingCheckins(true)

      const hoy = hoyLima()

      // Para check-in cargar TODOS los clientes activos: aplica para vendedor
      // (visita SUS clientes) y para repartidor (visita cualquiera al despachar).
      const [{ data: clientesData }, { data: checkinsData }] = await Promise.all([
        supabase
          .from('clientes')
          .select('id, razon_social, ruc, dni, telefono, direccion, distrito, zona_id, zonas(nombre), cliente_direcciones(direccion)')
          .eq('estado', 'activo')
          .order('razon_social'),
        supabase
          .from('gps_checkins')
          .select('*, clientes(razon_social)')
          .eq('usuario_id', user.id)
          .gte('created_at', hoy)
          .order('created_at', { ascending: false }),
      ])

      setClientes((clientesData ?? []) as unknown as Cliente[])

      const mapped = (checkinsData ?? [] as any[]).map((c: any) => ({
        ...c,
        cliente_nombre: c.clientes?.razon_social ?? '',
      }))
      setCheckinsDia(mapped)
      setLoadingCheckins(false)
    }
    init()
  }, [])

  async function cargarCheckinsDia(uid: string) {
    setLoadingCheckins(true)
    const hoy = hoyLima()

    const { data } = await supabase
      .from('gps_checkins')
      .select('*, clientes(razon_social)')
      .eq('usuario_id', uid)
      .gte('created_at', hoy)
      .order('created_at', { ascending: false })

    const mapped = (data ?? [] as any[]).map((c: any) => ({
      ...c,
      cliente_nombre: c.clientes?.razon_social ?? '',
    }))

    setCheckinsDia(mapped)
    setLoadingCheckins(false)
  }

  function obtenerGPS() {
    setGpsError(null)
    setCoordenadas(null)
    setObteniendoGPS(true)

    if (!navigator.geolocation) {
      setGpsError('Tu dispositivo no soporta geolocalización')
      setObteniendoGPS(false)
      return
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCoordenadas({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          precision: Math.round(pos.coords.accuracy),
        })
        setObteniendoGPS(false)
      },
      (err) => {
        switch (err.code) {
          case err.PERMISSION_DENIED:
            setGpsError('Permiso de ubicación denegado. Actívalo en la configuración del navegador.')
            break
          case err.POSITION_UNAVAILABLE:
            setGpsError('Ubicación no disponible. Verifica que el GPS esté activado.')
            break
          case err.TIMEOUT:
            setGpsError('Tiempo de espera agotado. Intenta nuevamente.')
            break
          default:
            setGpsError('Error al obtener ubicación.')
        }
        setObteniendoGPS(false)
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    )
  }

  async function registrarCheckin() {
  const esCliente = TIPOS_CLIENTE.includes(tipoVisita)
    if (esCliente && !clienteSeleccionado) {
      toast.error('Selecciona un cliente', { description: 'Este tipo de check-in requiere cliente.' })
      return
    }
    if (!coordenadas || !userId) return

    setEnviando(true)
    setMensajeError(null)
    setMensajeExito(null)

    try {
      const { error } = await supabase.from('gps_checkins').insert({
        usuario_id: userId,
        cliente_id: esCliente ? clienteSeleccionado : null,
        tipo: tipoVisita,
        latitud: coordenadas.lat,
        longitud: coordenadas.lng,
        precision_metros: coordenadas.precision,
      } as any)

      if (error) {
        setMensajeError('Error al registrar el check-in: ' + error.message)
        toast.error('No se pudo registrar el check-in', { description: error.message })
        return
      }

      const clienteNombre = esCliente
        ? (clientes.find((c) => c.id === clienteSeleccionado)?.razon_social ?? '')
        : 'Sin cliente'
      const tipoLabel = tipoLabels[tipoVisita]
      setMensajeExito(`${tipoLabel} registrado${esCliente ? ' en ' + clienteNombre : ''}`)
      toast.success(`${tipoLabel} registrado`, {
        description: esCliente ? clienteNombre : 'Check-in de jornada',
      })
      setClienteSeleccionado('')
      setCoordenadas(null)
      setTipoVisita('inicio_jornada')
      await cargarCheckinsDia(userId)
    } catch {
      setMensajeError('Error inesperado al registrar el check-in')
      toast.error('Error inesperado', { description: 'No se pudo registrar el check-in.' })
    } finally {
      setEnviando(false)
    }
  }

  const tipoLabels: Record<TipoVisita, string> = {
    inicio_jornada: 'Inicio de jornada',
    en_ruta: 'En ruta',
    regreso: 'Regreso a base',
    fin_jornada: 'Fin de jornada',
    entrada: 'Check-in cliente',
    salida: 'Check-out cliente',
    visita_sin_compra: 'Visita sin compra',
  }

  const tipoColors: Record<TipoVisita, string> = {
    inicio_jornada: 'bg-emerald-100 text-emerald-700',
    en_ruta: 'bg-blue-100 text-blue-700',
    regreso: 'bg-indigo-100 text-indigo-700',
    fin_jornada: 'bg-gray-100 text-gray-700',
    entrada: 'bg-green-100 text-green-700',
    salida: 'bg-amber-100 text-amber-700',
    visita_sin_compra: 'bg-purple-100 text-purple-700',
  }

  const tipoIcono: Record<TipoVisita, string> = {
    inicio_jornada: '🌅',
    en_ruta: '🚗',
    regreso: '🏠',
    fin_jornada: '🌙',
    entrada: '✅',
    salida: '👋',
    visita_sin_compra: '👁️',
  }

  // Agrupación: jornada (sin cliente) / cliente (con cliente)
  const TIPOS_JORNADA: TipoVisita[] = ['inicio_jornada', 'en_ruta', 'regreso', 'fin_jornada']
  const TIPOS_CLIENTE: TipoVisita[] = ['entrada', 'salida', 'visita_sin_compra']
  const requiereCliente = TIPOS_CLIENTE.includes(tipoVisita)

  /**
   * Búsqueda de cliente por nombre, RUC o DNI.
   *
   * Daniel: "no le permite buscar a los clientes por su nombre, solo le da la
   * lista completa para buscar, lo cual es muy tedioso". Con 379 clientes, un
   * desplegable en el celular no sirve estando en la calle.
   *
   * Se muestran los primeros 50 para no colgar el teléfono; al escribir, la
   * lista se acorta sola.
   */
  const clientesFiltrados = useMemo(() => {
    const q = busquedaCliente.trim().toLowerCase()
    const base = q ? filtrarClientes(clientes, q) : clientes
    return base.slice(0, 50)
  }, [clientes, busquedaCliente])

  const clienteElegido = clientes.find((c) => c.id === clienteSeleccionado) ?? null

  return (
    <div className="min-h-full">
      {/* Header */}
      <div className="bg-black text-white px-4 pt-6 pb-4 border-b-4 border-[#FBE600]">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <MapPin className="w-6 h-6" />
            <h1 className="text-xl font-bold">Check-in GPS</h1>
          </div>
          <Image src="/logo-agrocar.png" alt="AGROCAR" width={120} height={32} className="object-contain" />
        </div>
        <p className="text-gray-300 text-sm mt-1">Registra tus visitas con ubicación</p>
      </div>

      <div className="p-4 space-y-4">
        {mensajeExito && (
          <div className="bg-green-50 border border-green-200 text-green-700 flex items-center gap-2 px-4 py-3 rounded-xl">
            <CheckCircle className="w-4 h-4 shrink-0" />
            {mensajeExito}
          </div>
        )}
        {mensajeError && (
          <div className="bg-red-50 border border-red-200 text-red-700 flex items-center gap-2 px-4 py-3 rounded-xl">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {mensajeError}
          </div>
        )}

        {/* Tipo de check-in */}
        <Card className="border-0 shadow-sm">
          <CardContent className="p-4">
            <h3 className="font-semibold text-gray-800 mb-3">1. Tipo de Check-in</h3>

            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
              Jornada (sin cliente)
            </p>
            <div className="grid grid-cols-2 gap-2 mb-4">
              {TIPOS_JORNADA.map((tipo) => (
                <button
                  key={tipo}
                  onClick={() => setTipoVisita(tipo)}
                  className={`py-3 px-2 rounded-xl border-2 text-center text-sm font-medium transition-all ${
                    tipoVisita === tipo
                      ? 'border-[#FBE600] bg-yellow-50 text-black'
                      : 'border-gray-200 text-gray-600 hover:border-gray-300'
                  }`}
                >
                  <div className="text-xl mb-1">{tipoIcono[tipo]}</div>
                  <div className="text-xs leading-tight">{tipoLabels[tipo]}</div>
                </button>
              ))}
            </div>

            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
              Visita a cliente
            </p>
            <div className="grid grid-cols-3 gap-2">
              {TIPOS_CLIENTE.map((tipo) => (
                <button
                  key={tipo}
                  onClick={() => setTipoVisita(tipo)}
                  className={`py-3 px-2 rounded-xl border-2 text-center text-sm font-medium transition-all ${
                    tipoVisita === tipo
                      ? 'border-[#FBE600] bg-yellow-50 text-black'
                      : 'border-gray-200 text-gray-600 hover:border-gray-300'
                  }`}
                >
                  <div className="text-lg mb-1">{tipoIcono[tipo]}</div>
                  <div className="text-[11px] leading-tight">{tipoLabels[tipo]}</div>
                </button>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Selector de cliente (solo si el tipo requiere) */}
        {requiereCliente && (
          <Card className="border-0 shadow-sm">
            <CardContent className="p-4">
              <h3 className="font-semibold text-gray-800 mb-3">2. Cliente</h3>

              {/* Buscador: con 379 clientes, desplegar la lista entera y bajar
                  a dedo hasta encontrar uno era inservible en la calle. */}
              <div className="relative mb-2">
                <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  inputMode="search"
                  value={busquedaCliente}
                  onChange={(e) => setBusquedaCliente(e.target.value)}
                  placeholder="Buscar por nombre, RUC, dirección o zona..."
                  className="w-full h-12 pl-9 pr-9 border border-gray-200 rounded-xl text-sm bg-white focus:outline-none focus:border-[#FBE600]"
                />
                {busquedaCliente && (
                  <button
                    type="button"
                    onClick={() => setBusquedaCliente('')}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400"
                    aria-label="Limpiar búsqueda"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {clienteElegido ? (
                <div className="flex items-center justify-between gap-2 p-3 rounded-xl border-2 border-[#FBE600] bg-yellow-50">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-gray-900 truncate">{clienteElegido.razon_social}</p>
                    <p className="text-[11px] text-gray-500">
                      {clienteElegido.ruc ? `RUC ${clienteElegido.ruc}` : clienteElegido.dni ? `DNI ${clienteElegido.dni}` : 'Sin documento'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => { setClienteSeleccionado(''); setBusquedaCliente('') }}
                    className="text-xs font-semibold text-gray-600 px-3 py-1.5 rounded-lg border border-gray-200 shrink-0"
                  >
                    Cambiar
                  </button>
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto rounded-xl border border-gray-200 divide-y divide-gray-100">
                  {clientesFiltrados.length === 0 ? (
                    <p className="text-xs text-gray-400 text-center py-6">
                      {busquedaCliente ? 'Ningún cliente coincide' : 'Escribe para buscar'}
                    </p>
                  ) : (
                    clientesFiltrados.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setClienteSeleccionado(c.id)}
                        className="w-full text-left px-3 py-2.5 hover:bg-gray-50 active:bg-yellow-50"
                      >
                        <p className="text-sm text-gray-900 truncate">{c.razon_social}</p>
                        <p className="text-[11px] text-gray-500">
                          {c.ruc ? `RUC ${c.ruc}` : c.dni ? `DNI ${c.dni}` : 'Sin documento'}
                        </p>
                        {c.direccion && <p className="text-[11px] text-gray-500 truncate">{c.direccion}</p>}
                        {(c as any).zonas?.nombre && <div className="text-[11px] text-gray-400">{(c as any).zonas.nombre}</div>}
                      </button>
                    ))
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        )}

        {/* GPS */}
        <Card className="border-0 shadow-sm">
          <CardContent className="p-4">
            <h3 className="font-semibold text-gray-800 mb-3">{requiereCliente ? '3' : '2'}. Ubicación GPS</h3>

            <Button
              onClick={obtenerGPS}
              disabled={obteniendoGPS}
              variant="outline"
              className="w-full h-12 border-gray-300 text-gray-800 hover:bg-yellow-50 hover:border-[#FBE600]"
            >
              {obteniendoGPS ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Obteniendo ubicación...
                </>
              ) : (
                <>
                  <Navigation className="w-4 h-4" />
                  {coordenadas ? 'Actualizar ubicación' : 'Obtener mi ubicación'}
                </>
              )}
            </Button>

            {gpsError && (
              <div className="mt-2 flex items-start gap-1.5 text-red-600 text-xs">
                <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                {gpsError}
              </div>
            )}

            {coordenadas && (
              <div className="mt-3 space-y-2">
                <LeafletMap
                  height="200px"
                  markers={[{
                    id: 'me',
                    lat: coordenadas.lat,
                    lng: coordenadas.lng,
                    label: 'Tu ubicación',
                    description: `±${coordenadas.precision}m`,
                  }]}
                />
                <div className="bg-green-50 rounded-xl p-3">
                  <div className="flex items-center gap-1.5 text-green-700 font-medium text-sm mb-1">
                    <CheckCircle className="w-4 h-4" />
                    Ubicación obtenida
                  </div>
                  <div className="text-xs text-green-700 space-y-0.5">
                    <div>Lat: <span className="font-mono font-medium">{coordenadas.lat.toFixed(6)}</span></div>
                    <div>Lng: <span className="font-mono font-medium">{coordenadas.lng.toFixed(6)}</span></div>
                    <div>Precisión: <span className="font-medium">±{coordenadas.precision} m</span></div>
                  </div>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Botón registrar */}
        <Button
          onClick={registrarCheckin}
          disabled={(requiereCliente && !clienteSeleccionado) || !coordenadas || enviando}
          className="w-full h-16 bg-[#FBE600] hover:bg-[#E5D100] text-black font-bold text-lg rounded-2xl shadow-md"
        >
          {enviando ? (
            <>
              <Loader2 className="w-5 h-5 animate-spin" />
              Registrando...
            </>
          ) : (
            <>
              <MapPin className="w-6 h-6" />
              {tipoLabels[tipoVisita].toUpperCase()}
            </>
          )}
        </Button>

        {/* Check-ins del día */}
        <div>
          <h3 className="font-semibold text-gray-800 mb-3">Check-ins de Hoy</h3>
          {loadingCheckins ? (
            <div className="flex justify-center py-6">
              <Loader2 className="w-5 h-5 animate-spin text-gray-600" />
            </div>
          ) : checkinsDia.length === 0 ? (
            <div className="text-center py-8 text-gray-400 bg-gray-50 rounded-xl">
              <MapPin className="w-8 h-8 mx-auto mb-2 opacity-50" />
              <p className="text-sm">Sin check-ins hoy</p>
            </div>
          ) : (
            <div className="space-y-2">
              {checkinsDia.map((checkin) => (
                <Card key={checkin.id} className="border-0 shadow-sm">
                  <CardContent className="p-3">
                    <div className="flex items-start justify-between">
                      <div>
                        <div className="font-medium text-gray-900 text-sm">
                          {checkin.cliente_nombre ?? 'Cliente'}
                        </div>
                        <div className="flex items-center gap-1 mt-1 text-xs text-gray-500">
                          <Clock className="w-3 h-3" />
                          {formatDate(checkin.created_at)}
                        </div>
                        {(checkin as GpsCheckin & { precision_metros?: number }).precision_metros && (
                          <div className="text-xs text-gray-400 mt-0.5">
                            Precisión: ±{(checkin as GpsCheckin & { precision_metros?: number }).precision_metros}m
                          </div>
                        )}
                      </div>
                      <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${tipoColors[checkin.tipo as TipoVisita] ?? 'bg-gray-100 text-gray-700'}`}>
                        {tipoLabels[checkin.tipo as TipoVisita] ?? checkin.tipo}
                      </span>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
