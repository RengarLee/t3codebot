import { siteOrderLanguage } from "./banEvidence.ts";

const unavailable = {
  en: "T3 Code couldn't check the bot's hard bans, so this was blocked. Try again in a moment.",
  zh: "暂时查不到你的禁令，这次操作已拦下。稍后再试试。",
  de: "Deine Sperren konnten nicht geprüft werden. Die Aktion wurde gestoppt. Versuche es gleich noch einmal.",
  es: "No se pudieron comprobar tus bloqueos. Se detuvo la acción. Inténtalo de nuevo en un momento.",
  fr: "Impossible de vérifier tes interdictions. L’action a été bloquée. Réessaie dans un instant.",
  ja: "禁止事項を確認できなかったため、操作を止めました。少し待ってからもう一度試してください。",
  ko: "금지한 동작을 확인할 수 없어 작업을 멈췄어요. 잠시 후 다시 시도해 주세요.",
  pt: "Não foi possível verificar seus bloqueios. A ação foi interrompida. Tente de novo em instantes.",
  ru: "Не удалось проверить ваши запреты. Действие остановлено. Попробуйте чуть позже.",
  sv: "Dina spärrar kunde inte kontrolleras. Åtgärden stoppades. Försök igen om en stund.",
};

export function guardUnavailableMessage(locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  return unavailable[locale.split("-")[0] as keyof typeof unavailable] ?? unavailable.en;
}

const messages = {
  zh: ["用户禁止了：", "已拦下", "无法确认它会访问哪些网站", "此提供商无法执行网站禁令"],
  en: [
    "You prohibited: ",
    "Stopped",
    "its destinations cannot be verified",
    "this provider cannot enforce site bans",
  ],
  de: [
    "Von dir verboten: ",
    "Gestoppt",
    "die Zielseiten lassen sich nicht prüfen",
    "dieser Anbieter kann Website-Sperren nicht durchsetzen",
  ],
  es: [
    "Lo prohibiste: ",
    "Se detuvo",
    "no se pueden verificar los destinos",
    "este proveedor no puede bloquear sitios",
  ],
  fr: [
    "Tu l’as interdit : ",
    "Action bloquée",
    "les sites de destination sont inconnus",
    "ce fournisseur ne peut pas bloquer les sites",
  ],
  ja: [
    "ユーザーが禁止しました：",
    "停止しました",
    "アクセス先を確認できません",
    "このプロバイダーではサイトをブロックできません",
  ],
  ko: [
    "사용자가 금지했어요: ",
    "중지했어요",
    "접속할 사이트를 확인할 수 없어요",
    "이 제공자는 사이트를 차단할 수 없어요",
  ],
  pt: [
    "Você proibiu: ",
    "Interrompido",
    "não foi possível verificar os destinos",
    "este provedor não consegue bloquear sites",
  ],
  ru: [
    "Вы запретили: ",
    "Остановлено",
    "невозможно проверить адреса назначения",
    "этот провайдер не может блокировать сайты",
  ],
  sv: [
    "Du förbjöd: ",
    "Stoppade",
    "målsidorna kan inte kontrolleras",
    "leverantören kan inte blockera webbplatser",
  ],
} as const;

function ruleLanguage(rule: string, locale: string) {
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(rule)
    ? "ja"
    : /\p{Script=Han}/u.test(rule)
      ? "zh"
      : (siteOrderLanguage(rule) ?? locale.split("-")[0]);
}

export function formatBanStop(
  reason: "site" | "unknown" | "provider",
  rule: string,
  label: string,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
) {
  const language = ruleLanguage(rule, locale);
  const [prefix, stopped, unknown, provider] =
    messages[language as keyof typeof messages] ?? messages.en;
  const refusal = prefix + rule.replace(/\s+/gu, " ").trim();
  if (reason === "site") return `${stopped} ${label} · ${refusal}`;
  const why = reason === "provider" ? provider : unknown;
  const name = label === "acpRegistry" ? "ACP" : label;
  if (language === "zh" || language === "ja") return `${stopped} ${name}（${why}）· ${refusal}`;
  return `${stopped} ${name} (${why}) · ${refusal}`;
}

const states = {
  zh: {
    active: "网站禁令已生效",
    pending: "禁令等待生效，已有会话还在运行",
    lifted: "可以再打开了",
    removed: "这条规则已解除",
  },
  en: {
    active: "Site ban is now active",
    pending: "Site ban pending until earlier turns finish",
    lifted: "You can open this site again",
    removed: "Rule removed",
  },
  de: {
    active: "Website-Sperre ist aktiv",
    pending: "Website-Sperre wartet auf laufende Vorgänge",
    lifted: "Website wieder freigegeben",
    removed: "Regel aufgehoben",
  },
  es: {
    active: "El bloqueo del sitio ya está activo",
    pending: "El bloqueo espera a que terminen las sesiones en curso",
    lifted: "Ya se puede abrir el sitio",
    removed: "Regla eliminada",
  },
  fr: {
    active: "Le blocage du site est actif",
    pending: "Le blocage attend la fin des sessions en cours",
    lifted: "Le site est de nouveau accessible",
    removed: "Règle supprimée",
  },
  ja: {
    active: "サイトのブロックが有効になりました",
    pending: "実行中の処理が終了するとブロックが有効になります",
    lifted: "再びサイトを開けます",
    removed: "ルールを解除しました",
  },
  ko: {
    active: "사이트 차단이 적용됐어요",
    pending: "실행 중인 작업이 끝나면 차단돼요",
    lifted: "사이트를 다시 열 수 있어요",
    removed: "규칙을 해제했어요",
  },
  pt: {
    active: "O bloqueio do site já está ativo",
    pending: "O bloqueio aguarda as sessões em andamento",
    lifted: "O site pode ser aberto novamente",
    removed: "Regra removida",
  },
  ru: {
    active: "Блокировка сайта вступила в силу",
    pending: "Блокировка вступит в силу после завершения текущих сеансов",
    lifted: "Сайт снова можно открывать",
    removed: "Правило отменено",
  },
  sv: {
    active: "Webbplatsen är nu blockerad",
    pending: "Blockeringen väntar tills pågående körningar är klara",
    lifted: "Webbplatsen kan öppnas igen",
    removed: "Regeln har tagits bort",
  },
};

export function banStateMessage(
  state: "active" | "pending" | "lifted" | "removed",
  target: string,
  rule: string,
  locale = Intl.DateTimeFormat().resolvedOptions().locale,
) {
  const language = ruleLanguage(rule, locale);
  return `${target} · ${(states[language as keyof typeof states] ?? states.en)[state]}`;
}
