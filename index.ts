import z from 'zod'
import ics, { EventAttributes } from 'ics'
import { writeFileSync } from 'fs'

const MILE_IN_METERS = 1609.344

const CALENDARS = [
  { file: 'events.ics', latitude: 48.8571346, longitude: 2.3479679, radiusMiles: 8 }, // Paris
  { file: 'events_le_mans.ics', latitude: 48.00611, longitude: 0.199556, radiusMiles: 4 },
  { file: 'events_bretigny.ics', latitude: 48.6009488, longitude: 2.2577348, radiusMiles: 8 },
]

// API used by https://playriftbound.com/en-US/events. It only accepts the Apollo persisted
// queries of the site. If a query hash stops working (PersistedQueryNotFound), take the new id
// of the operation from the site's persisted query manifest: the JS chunk whose content holds
// `"name":"CompeteTournamentSearch"`, listed in the browser's network tab.
const GQL_URL = 'https://playriftbound.com/api/gql'
const QUERY_HASHES = {
  CompeteTournamentSearch: '868030f676276bec926c740aada7129713d4097f6e2dd7c3a0451c4fb43852eb',
}
const GQL_HEADERS = {
  'content-type': 'application/json',
  'apollographql-client-name': 'Esports Web',
  'apollographql-client-version': '4b291a7',
}
const PAGE_SIZE = 100
const MAX_PAGES = 10

// The search gives no end time: the duration comes from the event type and start hour.
const HOUR_MS = 60 * 60 * 1000
const LONG_EVENT_TYPES = ['PRE_RIFT', 'SUMMONER_SKIRMISH', 'CHALLENGE_SERIES'] // all-day when starting in the morning
const EVENTS_TIMEZONE = 'Europe/Paris' // every calendar is in France

const startHourInEventsTimezone = (date: Date) =>
  Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: EVENTS_TIMEZONE }).format(date))

const estimateDurationMs = (tournamentType: string | null | undefined, startDate: Date) => {
  const startsInTheMorning = startHourInEventsTimezone(startDate) < 12
  if (tournamentType && LONG_EVENT_TYPES.includes(tournamentType) && startsInTheMorning) return 8 * HOUR_MS
  return 3 * HOUR_MS
}

const tournamentSchema = z.object({
  distanceMeters: z.number().nullish(),
  organizer: z.object({ name: z.string() }),
  tournament: z.object({
    id: z.string(),
    name: z.string(),
    startsAt: z.string(),
    pricing: z.string().nullish(),
    entryFee: z.object({ currency: z.string(), minorUnits: z.number() }).nullish(),
    config: z
      .object({
        format: z.string().nullish(),
        playerFormat: z.string().nullish(),
        tournamentType: z.string().nullish(),
        participantCapacity: z.number().nullish(),
      })
      .nullish(),
    registrantCounts: z.array(z.object({ count: z.number(), status: z.string() })).nullish(),
    tournamentLocation: z
      .object({
        formattedAddress: z.string().nullish(),
        latitude: z.number().nullish(),
        longitude: z.number().nullish(),
      })
      .nullish(),
  }),
})
type Tournament = z.infer<typeof tournamentSchema>

const searchDataSchema = z.object({
  competeTournamentSearch: z.object({
    edges: z.array(z.object({ node: tournamentSchema })),
    pageInfo: z.object({ endCursor: z.string().nullable(), hasNextPage: z.boolean() }),
  }),
})

const gqlErrorsSchema = z.object({ errors: z.array(z.object({ message: z.string() })).nullish(), data: z.unknown() })

const queryGql = async <T extends z.ZodTypeAny>(
  operationName: keyof typeof QUERY_HASHES,
  variables: object,
  dataSchema: T,
): Promise<z.infer<T>> => {
  const params = new URLSearchParams({
    operationName,
    variables: JSON.stringify(variables),
    extensions: JSON.stringify({ persistedQuery: { version: 1, sha256Hash: QUERY_HASHES[operationName] } }),
  })
  const response = await fetch(`${GQL_URL}?${params}`, { headers: GQL_HEADERS })
  const body = gqlErrorsSchema.parse(await response.json())
  if (!response.ok || body.errors?.length || !body.data) {
    throw new Error(`Riftbound API error on ${operationName} (HTTP ${response.status}): ${JSON.stringify(body.errors)}`)
  }
  return dataSchema.parse(body.data)
}

const humanize = (value: string | null | undefined) =>
  value ? value.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : undefined

const toDateArray = (date: Date): ics.DateArray => [
  date.getUTCFullYear(),
  date.getUTCMonth() + 1,
  date.getUTCDate(),
  date.getUTCHours(),
  date.getUTCMinutes(),
]

const mapTournamentToICSEvent = ({ organizer, tournament }: Tournament): EventAttributes => {
  const { config, entryFee, tournamentLocation: location } = tournament
  const startDate = new Date(tournament.startsAt)
  const endDate = new Date(startDate.getTime() + estimateDurationMs(config?.tournamentType, startDate))
  const url = `https://playriftbound.com/en-US/events/${tournament.id}`

  const registered = tournament.registrantCounts?.find((c) => c.status === 'REGISTERED')?.count ?? 0
  const price = entryFee
    ? new Intl.NumberFormat('fr-FR', { style: 'currency', currency: entryFee.currency }).format(entryFee.minorUnits / 100)
    : tournament.pricing === 'FREE' ? 'Gratuit' : humanize(tournament.pricing)
  // The link also opens the description: Google Calendar and Outlook do not show the URL field.
  const summary = [
    [humanize(config?.tournamentType), humanize(config?.playerFormat)?.replace('One v one', '1v1'), humanize(config?.format)]
      .filter(Boolean)
      .join(' • '),
    price && `Prix : ${price}`,
    config?.participantCapacity && `Joueurs : ${registered}/${config.participantCapacity}`,
  ]
    .filter(Boolean)
    .join('\n')
  const description = [url, summary].filter(Boolean).join('\n\n')

  return {
    uid: `${tournament.id}@playriftbound.com`,
    start: toDateArray(startDate),
    startInputType: 'utc',
    startOutputType: 'utc',
    end: toDateArray(endDate),
    endInputType: 'utc',
    endOutputType: 'utc',
    title: `${organizer.name} - ${tournament.name}`,
    description,
    location: location?.formattedAddress ?? undefined,
    url,
    geo: location?.latitude != null && location?.longitude != null ? { lat: location.latitude, lon: location.longitude } : undefined,
    lastModified: toDateArray(new Date()),
  }
}

const searchTournaments = async (latitude: number, longitude: number, radiusMiles: number) => {
  const tournaments: Tournament[] = []
  let after: string | null = null

  for (let page = 0; page < MAX_PAGES; page++) {
    const data: z.infer<typeof searchDataSchema> = await queryGql(
      'CompeteTournamentSearch',
      {
        sport: 'rb',
        first: PAGE_SIZE,
        filter: {
          rb: {
            coords: { latitude, longitude },
            startDate: new Date().toISOString(),
            distanceMeters: Math.round(radiusMiles * MILE_IN_METERS),
          },
        },
        sortBy: { rb: 'DATE' },
        ...(after ? { after } : {}),
      },
      searchDataSchema,
    )
    const { edges, pageInfo } = data.competeTournamentSearch
    tournaments.push(...edges.map((edge) => edge.node))
    if (!pageInfo.hasNextPage || !pageInfo.endCursor) break
    after = pageInfo.endCursor
  }

  return tournaments
}

for (const { file, latitude, longitude, radiusMiles } of CALENDARS) {
  const tournaments = await searchTournaments(latitude, longitude, radiusMiles)
  const { error, value } = ics.createEvents(tournaments.map(mapTournamentToICSEvent))
  if (error || !value) {
    console.error(`ICS ERROR for ${file}`, error)
    process.exitCode = 1
    continue
  }
  writeFileSync(file, value)
  console.log(`${file}: ${tournaments.length} events`)
}
