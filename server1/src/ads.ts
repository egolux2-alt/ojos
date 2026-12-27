export interface AdDefinition {
  id: string;
  title: string;
  description: string;
  durationSeconds: number;
  rewardPoints: number;
  accent: string;
}

export const ads: AdDefinition[] = [
  {
    id: "quick-survey",
    title: "Encuesta exprés",
    description: "Una pausa breve por puntos rápidos.",
    durationSeconds: 12,
    rewardPoints: 15,
    accent: "violet",
  },
  {
    id: "daily-discovery",
    title: "Descubrimiento diario",
    description: "Mira una recomendación y suma a tu saldo.",
    durationSeconds: 20,
    rewardPoints: 30,
    accent: "cyan",
  },
  {
    id: "bonus-story",
    title: "Historia destacada",
    description: "Un contenido más largo, una recompensa mayor.",
    durationSeconds: 30,
    rewardPoints: 50,
    accent: "amber",
  },
];

export function findAd(adId: string): AdDefinition | undefined {
  return ads.find((ad) => ad.id === adId);
}
