export interface CarrierDescriptor {
  /** Stable code stored on shipments (`carrierCode`). */
  code: string;
  displayName: string;
  /** Alternative names people type in the free-text carrier field (lowercase, accents removed). */
  aliases: string[];
  /** Deep link with `{code}`; null when there is no deep link we could confirm. */
  trackingUrlTemplate: string | null;
  /** The carrier's tracking page, for the operator, when there is no deep link. */
  landingPageUrl: string | null;
  /** Regular expression source for a normalized tracking code; null = anything the shipment rules accept. */
  codePattern: string | null;
  codeExample: string | null;
  /** Upper-case the code before validating and saving. */
  uppercase: boolean;
  /** The deep link was opened and the code parameter survived (see docs/README: Carriers). */
  urlVerified: boolean;
}

export const CARRIER_CATALOG: readonly CarrierDescriptor[] = [
  {
    code: 'correios',
    displayName: 'Correios',
    aliases: ['correio', 'sedex', 'pac', 'ect', 'correios sedex', 'correios pac'],
    trackingUrlTemplate: 'https://rastreamento.correios.com.br/app/index.php?objetos={code}',
    landingPageUrl: 'https://rastreamento.correios.com.br/',
    codePattern: '^[A-Z]{2}[0-9]{9}[A-Z]{2}$',
    codeExample: 'AB123456789BR',
    uppercase: true,
    urlVerified: true,
  },
  {
    code: 'jadlog',
    displayName: 'Jadlog',
    aliases: ['jad log'],
    trackingUrlTemplate: 'https://www.jadlog.com.br/jadlog/tracking?cte={code}',
    landingPageUrl: 'https://www.jadlog.com.br/jadlog/captcha',
    codePattern: '^[0-9]{10,14}$',
    codeExample: '10000000000000',
    uppercase: false,
    urlVerified: true,
  },
  {
    code: 'loggi',
    displayName: 'Loggi',
    aliases: [],
    trackingUrlTemplate: 'https://www.loggi.com/rastreador/{code}',
    landingPageUrl: 'https://www.loggi.com/rastreador/',
    codePattern: '^[A-Z0-9]{6,20}$',
    codeExample: null,
    uppercase: true,
    urlVerified: true,
  },
  {
    code: 'total_express',
    displayName: 'Total Express',
    aliases: ['totalexpress', 'total'],
    trackingUrlTemplate: null,
    landingPageUrl: 'https://tracking.totalexpress.com.br/',
    codePattern: '^[A-Z0-9-]{6,30}$',
    codeExample: null,
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'azul_cargo',
    displayName: 'Azul Cargo Express',
    aliases: ['azul', 'azul cargo', 'azulcargo'],
    trackingUrlTemplate: null,
    landingPageUrl: 'https://www.azulcargoexpress.com.br/',
    codePattern: '^[A-Z0-9-]{6,30}$',
    codeExample: null,
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'braspress',
    displayName: 'Braspress',
    aliases: [],
    trackingUrlTemplate: null,
    landingPageUrl: 'https://www.braspress.com/',
    codePattern: '^[A-Z0-9-]{6,30}$',
    codeExample: null,
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'rapidao_cometa',
    displayName: 'Rapidão Cometa',
    aliases: ['rapidao', 'cometa', 'rapidao cometa'],
    trackingUrlTemplate: null,
    landingPageUrl: 'https://www.rapidaocometa.com.br/',
    codePattern: '^[A-Z0-9-]{6,30}$',
    codeExample: null,
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'jamef',
    displayName: 'Jamef',
    aliases: [],
    trackingUrlTemplate: null,
    landingPageUrl: 'https://www.jamef.com.br/',
    codePattern: '^[A-Z0-9-]{6,30}$',
    codeExample: null,
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'mercado_envios',
    displayName: 'Mercado Envios',
    aliases: ['mercado livre', 'mercadolivre', 'mercado envio', 'meli', 'flex'],
    trackingUrlTemplate: null,
    landingPageUrl: null,
    codePattern: '^[0-9]{9,14}$',
    codeExample: null,
    uppercase: false,
    urlVerified: false,
  },
  {
    code: 'dhl',
    displayName: 'DHL',
    aliases: ['dhl express'],
    trackingUrlTemplate: 'https://www.dhl.com/br-pt/home/tracking/tracking-express.html?submit=1&tracking-id={code}',
    landingPageUrl: 'https://www.dhl.com/br-pt/home/tracking.html',
    codePattern: '^[A-Z0-9]{10,20}$',
    codeExample: '1234567890',
    uppercase: true,
    urlVerified: false,
  },
  {
    code: 'fedex',
    displayName: 'FedEx',
    aliases: ['fed ex', 'federal express'],
    trackingUrlTemplate: 'https://www.fedex.com/fedextrack/?trknbr={code}',
    landingPageUrl: 'https://www.fedex.com/fedextrack/',
    codePattern: '^[0-9]{12,22}$',
    codeExample: '123456789012',
    uppercase: false,
    urlVerified: true,
  },
  {
    code: 'ups',
    displayName: 'UPS',
    aliases: ['united parcel service'],
    trackingUrlTemplate: 'https://www.ups.com/track?loc=pt_BR&tracknum={code}',
    landingPageUrl: 'https://www.ups.com/track',
    codePattern: '^(1Z[0-9A-Z]{16}|T[0-9]{10}|[0-9]{9})$',
    codeExample: '1Z999AA10123456784',
    uppercase: true,
    urlVerified: true,
  },
  {
    code: 'outro',
    displayName: 'Outro',
    aliases: ['outros', 'other', 'manual'],
    trackingUrlTemplate: null,
    landingPageUrl: null,
    codePattern: null,
    codeExample: null,
    uppercase: false,
    urlVerified: false,
  },
];
