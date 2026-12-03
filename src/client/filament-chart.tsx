import type { Material, ProductionLog } from '../shared/types'

type Mode = 'stock' | 'used'
type Bar = { label: string; value: number; color: string }
type Group = { label: string; total: number; bars: Bar[] }

const FALLBACK_COLORS = [
  '#F5F2EA',
  '#1C1C1C',
  '#E8B4B8',
  '#EDE6D6',
  '#A9744F',
  '#D9D9D4',
  '#7FB3D5',
  '#F5B041',
]

const THIRTY_DAYS = 30 * 86_400_000

function groupFilaments(materials: Material[], logs: ProductionLog[], mode: Mode): Group[] {
  const since = Date.now() - THIRTY_DAYS
  const used = new Map<string, number>()
  if (mode === 'used') {
    for (const log of logs) {
      if (!log.materialId || log.createdAt < since) continue
      used.set(log.materialId, (used.get(log.materialId) ?? 0) + log.weightUsed)
    }
  }

  const groups = new Map<string, Map<string, Bar>>()
  materials.forEach((material, index) => {
    const type = material.filamentType || 'Sem classificação'
    const detail = material.finish && material.finish !== 'comum' ? material.finish : null
    const label = [material.colorName || 'Sem cor', detail].filter(Boolean).join(' · ')
    const value = mode === 'stock' ? material.currentStock : (used.get(material.id) ?? 0)
    const color = material.colorHex || FALLBACK_COLORS[index % FALLBACK_COLORS.length]
    const bars = groups.get(type) ?? new Map<string, Bar>()
    groups.set(type, bars)
    const bar = bars.get(label)
    if (bar) bar.value += value
    else bars.set(label, { label, value, color })
  })

  return [...groups.entries()]
    .map(([label, bars]) => {
      const list = [...bars.values()]
      return { label, bars: list, total: list.reduce((sum, bar) => sum + bar.value, 0) }
    })
    .sort((a, b) => b.total - a.total)
}

export function FilamentChart({
  materials,
  logs,
  mode,
}: {
  materials: Material[]
  logs: ProductionLog[]
  mode: Mode
}) {
  const groups = groupFilaments(materials, logs, mode)
  if (!groups.length) {
    return <p className="calc-hint">Cadastre filamentos com tipo e cor para ver o gráfico.</p>
  }

  const max = Math.max(1, ...groups.flatMap((group) => group.bars.map((bar) => bar.value)))
  const axisMax = Math.max(100, Math.ceil(max / 50) * 50)
  const width = 760
  const height = 300
  const left = 54
  const right = 16
  const top = 16
  const bottom = 54
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  const groupWidth = plotWidth / groups.length
  const ticks = [0, 0.25, 0.5, 0.75, 1]

  return (
    <div className="filament-chart">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Gramas por tipo de filamento e cor — ${
          mode === 'stock' ? 'em estoque' : 'consumidas nos últimos 30 dias'
        }`}
      >
        {ticks.map((tick) => {
          const y = top + plotHeight - tick * plotHeight
          return (
            <g key={tick}>
              <line x1={left} x2={width - right} y1={y} y2={y} className="chart-grid" />
              <text x={left - 8} y={y + 4} textAnchor="end" className="chart-axis">
                {Math.round(tick * axisMax)}
              </text>
            </g>
          )
        })}
        {groups.map((group, groupIndex) => {
          const startX = left + groupIndex * groupWidth
          const gap = 6
          const barWidth = Math.min(
            46,
            (groupWidth * 0.82 - gap * (group.bars.length - 1)) / Math.max(1, group.bars.length),
          )
          const totalWidth = barWidth * group.bars.length + gap * (group.bars.length - 1)
          const firstX = startX + (groupWidth - totalWidth) / 2
          return (
            <g key={group.label}>
              {group.bars.map((bar, barIndex) => {
                const barHeight = (bar.value / axisMax) * plotHeight
                const x = firstX + barIndex * (barWidth + gap)
                const y = top + plotHeight - barHeight
                return (
                  <g key={`${bar.label}-${barIndex}`}>
                    <rect
                      x={x}
                      y={y}
                      width={barWidth}
                      height={Math.max(0, barHeight)}
                      rx={3}
                      fill={bar.color}
                      stroke="rgba(0, 0, 0, 0.18)"
                    >
                      <title>{`${group.label} · ${bar.label}: ${Math.round(bar.value)} g`}</title>
                    </rect>
                    {bar.value > 0 && (
                      <text
                        x={x + barWidth / 2}
                        y={y - 6}
                        textAnchor="middle"
                        className="chart-value"
                      >
                        {Math.round(bar.value)}
                      </text>
                    )}
                  </g>
                )
              })}
              <text
                x={startX + groupWidth / 2}
                y={height - 28}
                textAnchor="middle"
                className="chart-group"
              >
                {group.label}
              </text>
              <text
                x={startX + groupWidth / 2}
                y={height - 12}
                textAnchor="middle"
                className="chart-axis"
              >
                {Math.round(group.total)} g
              </text>
            </g>
          )
        })}
      </svg>
      <ul className="chart-legend">
        {groups.flatMap((group, groupIndex) =>
          group.bars.map((bar, barIndex) => (
            <li key={`${group.label}-${bar.label}-${groupIndex}-${barIndex}`}>
              <span className="swatch" style={{ background: bar.color }} aria-hidden="true" />
              {group.label} · {bar.label}
            </li>
          )),
        )}
      </ul>
    </div>
  )
}
