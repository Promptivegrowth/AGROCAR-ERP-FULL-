'use client'

import { AlertTriangle } from 'lucide-react'
import { formatDate } from '@/lib/utils'
import { despachoMuyAdelantado, diasDesdeHoy } from '@/lib/fechas-pe'

/**
 * Aviso en rojo cuando la fecha de despacho está a más de 7 días.
 * No bloquea: solo hace que el error de calendario se note al registrar
 * (caso B002-2895: 01/01/2027 en vez de 01/12/2026).
 */
export function AvisoFechaDespacho({ fecha, compacto = false }: { fecha?: string | null; compacto?: boolean }) {
  if (!fecha || !despachoMuyAdelantado(fecha)) return null
  const dias = diasDesdeHoy(fecha)
  return (
    <div
      role="alert"
      data-aviso-fecha-despacho
      className={`flex items-start gap-2 rounded-md border border-red-300 bg-red-50 text-red-700 ${compacto ? 'mt-1 px-2 py-1 text-[11px]' : 'mt-2 px-3 py-2 text-xs'}`}
    >
      <AlertTriangle className={`${compacto ? 'w-3.5 h-3.5' : 'w-4 h-4'} shrink-0 mt-0.5`} />
      <div>
        <p className="font-semibold">
          ¿Seguro? El despacho es el {formatDate(fecha)}, dentro de {dias} días.
        </p>
        {!compacto && (
          <p className="mt-0.5">
            Revisa el día, el mes y el año. Si el pedido es para antes, corrígela: con una fecha tan
            adelantada el comprobante sale con la fecha de hoy y el pedido no aparece en el movimiento del día del reparto.
          </p>
        )}
      </div>
    </div>
  )
}
