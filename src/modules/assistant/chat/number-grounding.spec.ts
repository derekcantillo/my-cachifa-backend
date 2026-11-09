import { extractFigures, verifyNumbers } from './number-grounding';

const TOOL_RESULT = JSON.stringify({
  netWorth: 12345678.5,
  cardDebt: 4539024,
  creditLimit: 4300000,
  metrics: [
    {
      value: 105.6,
      sentence:
        'Usas el 105,6 % del cupo de tus tarjetas: debes 4.539.024 con un cupo de 4.300.000.',
    },
  ],
  savingsPct: 30.46,
});

describe('extractFigures', () => {
  it.each([
    ['Debes $4.539.024 en la tarjeta.', ['$4.539.024'], 'COP'],
    ['Debes 4.539.024.', ['4.539.024'], 'COP'],
    ['Unos 4,5 millones.', ['4,5 millones'], 'COP'],
    ['Usas el 105,6 % del cupo.', ['105,6 %'], 'PCT'],
    ['Ahorraste 30%.', ['30%'], 'PCT'],
    ['Son 250 mil pesos.', ['250 mil'], 'COP'],
  ])('%s', (text, raws, kind) => {
    const figures = extractFigures(text);
    expect(figures.map((f) => f.raw)).toEqual(raws);
    expect(figures.every((f) => f.kind === kind)).toBe(true);
  });

  it.each([
    'Te faltan 3 cuotas de la compra, vas en la 9/24.',
    'El 28/10/2026 a las 10:30 y el 2026-11-08.',
    'PERSONA_7 y TEL_3 te escribieron; NUMERO_12 es la cuenta.',
    'En 2026 tuviste 3 períodos y 12 meses de colchón.',
  ])('no toma como cifra: %s', (text) => {
    expect(extractFigures(text)).toEqual([]);
  });
});

describe('verifyNumbers', () => {
  it('acepta las cifras que vienen de una herramienta, también redondeadas', () => {
    const answer =
      'Debes 4.539.024 con un cupo de 4.300.000: usas el 105,6 % del cupo (unos 4,5 millones). Ahorraste el 30 % de tu ingreso.';

    expect(verifyNumbers(answer, [TOOL_RESULT])).toEqual({
      ok: true,
      checked: 5,
      unverified: [],
    });
  });

  it('rechaza una cifra inventada (una resta que hizo el modelo)', () => {
    // 4.539.024 − 4.300.000 = 239.024: the tool never returned it.
    const answer =
      'Debes 4.539.024 y tu sobrecupo es de $239.024, el 5,6 % del cupo.';

    expect(verifyNumbers(answer, [TOOL_RESULT])).toEqual({
      ok: false,
      checked: 3,
      unverified: ['$239.024', '5,6 %'],
    });
  });

  it('acepta las cifras que escribió Derek', () => {
    const result = verifyNumbers('Sí, 2.000.000 es el 16,2 % de tu ingreso.', [
      '¿Puedo gastar 2.000.000?',
      JSON.stringify({ pct: 16.2 }),
    ]);

    expect(result.ok).toBe(true);
  });

  it('lee también el formato en inglés', () => {
    expect(verifyNumbers('You owe 4,539,024.', [TOOL_RESULT]).ok).toBe(true);
  });

  it('un texto sin cifras siempre pasa', () => {
    expect(verifyNumbers('Vas bien este mes.', [])).toEqual({
      ok: true,
      checked: 0,
      unverified: [],
    });
  });
});
