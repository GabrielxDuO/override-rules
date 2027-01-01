import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildFeatureFlags } from "../../args/parse";
import { analyzeNodes } from "../../analysis/classify";
import { buildBaseLists } from "../../builders/base-lists";
import { assembleConfig } from "../../builders/assemble";
import { buildProxyGroups } from "../../builders/proxy-groups";
import { PROXY_GROUPS } from "../../data/group-names";
import { ruleSets } from "../../data/rule-sets";
import type { ClashConfig } from "../../types/clash";
import type { ProxyGroup } from "../../types/proxy";
import type { ScriptArgs } from "../../types/args";

function run(args: ScriptArgs, config: ClashConfig): ClashConfig {
	const flags = buildFeatureFlags(args);
	const proxies = config.proxies ?? [];
	const nodes = analyzeNodes(proxies, flags.countryThreshold, flags);
	const lists = buildBaseLists({
		groupType: flags.groupType,
		landing: nodes.landing,
		landingNodes: nodes.landingNodes,
		hasLowCost: nodes.hasLowCost,
		nonLandingNodes: nodes.nonLandingNodes,
		tailscaleNodes: nodes.tailscaleNodes,
		regexFilter: flags.regexFilter,
		regions: nodes.regionLayout,
	});
	const proxyGroups = buildProxyGroups({ flags, nodes, lists });
	return assembleConfig(config, { flags, nodes, proxyGroups });
}

function group(config: ClashConfig, name: string): ProxyGroup | undefined {
	return config["proxy-groups"]?.find((item) => item.name === name);
}

const CONFIG: ClashConfig = {
	proxies: [{ name: "香港01" }, { name: "香港02" }, { name: "美国01" }, { name: "美国02" }],
	hosts: { "example.com": ["1.2.3.4"] },
};

describe("grouptype=3", () => {
	it("保留可手动选择的地区组，优选卡片隐藏且只测速真实节点", () => {
		const result = run({ grouptype: "3" }, CONFIG);
		const manual = group(result, "香港节点");
		const auto = group(result, "香港优选");
		assert.equal(manual?.type, "select");
		assert.equal(manual?.hidden, undefined);
		assert.deepEqual(manual?.proxies, ["香港优选", "香港01", "香港02"]);
		assert.equal(auto?.type, "url-test");
		assert.equal(auto.hidden, true);
		assert.equal(auto.lazy, true);
		assert.equal(auto.interval, 60);
		assert.equal(auto.tolerance, 20);
		assert.deepEqual(auto.proxies, ["香港01", "香港02"]);
		assert.deepEqual(group(result, "自动选择")?.proxies, ["香港优选", "美国优选"]);
		assert.deepEqual(group(result, "故障转移")?.proxies, ["香港节点", "美国节点"]);
		for (const name of ["选择代理", "Pixiv", "Telegram", "金融服务", "静态资源"]) {
			const candidates = group(result, name)?.proxies ?? [];
			const i = candidates.indexOf("香港节点");
			assert.ok(i >= 0);
			assert.deepEqual(candidates.slice(i, i + 4), [
				"香港节点",
				"香港优选",
				"美国节点",
				"美国优选",
			]);
		}
	});
	it("仅一个达标地区仍可切换，零个达标地区不残留优选引用", () => {
		const single = run(
			{ grouptype: "3" },
			{ proxies: [{ name: "香港01" }, { name: "香港02" }, { name: "日本01" }] }
		);
		assert.deepEqual(group(single, "自动选择")?.proxies, ["香港优选"]);
		assert.equal(group(single, "日本优选"), undefined);
		const flat = run({ grouptype: "3" }, { proxies: [{ name: "香港01" }] });
		assert.deepEqual(group(flat, "自动选择")?.proxies, ["香港01"]);
		assert.ok(!JSON.stringify(flat["proxy-groups"]).includes("优选"));
	});
	it("正则模式的两组共享过滤条件，排除落地和 Tailscale 节点", () => {
		const result = run(
			{ grouptype: "3", regex: "true" },
			{
				proxies: [
					...(CONFIG.proxies ?? []),
					{ name: "香港落地", "dialer-proxy": "前置代理" },
					{ name: "香港TS", type: "tailscale" },
				],
			}
		);
		const manual = group(result, "香港节点");
		const auto = group(result, "香港优选");
		assert.deepEqual(manual?.proxies, ["香港优选"]);
		assert.equal(auto?.proxies, undefined);
		assert.equal(auto?.["include-all"], true);
		assert.equal(manual?.["include-all"], true);
		assert.ok(auto?.filter);
		assert.equal(manual.filter, auto.filter);
		assert.equal(auto["exclude-filter"], "^(?:香港TS|香港落地)$");
		assert.equal(manual["exclude-filter"], auto["exclude-filter"]);
		assert.equal(group(result, "低倍率节点"), undefined);
	});
	it("保留特殊服务的地区限制及低倍率开关", () => {
		const result = run(
			{ grouptype: "3", lowcost: "true" },
			{ proxies: [...(CONFIG.proxies ?? []), { name: "台湾01" }, { name: "台湾 0.2x" }] }
		);
		assert.deepEqual(group(result, "哔哩哔哩")?.proxies, [
			"DIRECT",
			"台湾节点",
			"台湾优选",
			"香港节点",
			"香港优选",
		]);
		assert.deepEqual(group(result, "巴哈姆特")?.proxies?.slice(0, 2), ["台湾节点", "台湾优选"]);
		assert.equal(group(result, "低倍率节点")?.type, "url-test");
		assert.equal(group(result, "静态资源")?.proxies?.[0], "低倍率节点");
	});
	it("旧模式不生成额外的优选组", () => {
		for (const grouptype of ["0", "1", "2"]) {
			const result = run({ grouptype }, CONFIG);
			assert.ok(!JSON.stringify(result["proxy-groups"]).includes("优选"));
			assert.equal(
				group(result, "香港节点")?.type,
				["select", "url-test", "load-balance"][Number(grouptype)]
			);
		}
	});
});

describe("assembleConfig", () => {
	it("追加 GLOBAL 组并以其前置组为候选", () => {
		const result = run({}, CONFIG);
		const groups = result["proxy-groups"] ?? [];
		const global = groups.at(-1);

		assert.equal(global?.name, PROXY_GROUPS.GLOBAL);
		assert.equal(global?.["include-all"], true);
		assert.deepEqual(
			global?.proxies,
			groups.slice(0, -1).map((item) => item.name)
		);
	});

	it("保留上游 proxies 与 hosts", () => {
		const result = run({}, CONFIG);
		assert.deepEqual(result.proxies, CONFIG.proxies);
		assert.deepEqual(result.hosts, CONFIG.hosts);
	});

	it("丢弃无名称节点，不写入 proxies 或代理组", () => {
		const result = run({}, { proxies: [{ name: "" }, { name: "香港01" }] });

		assert.deepEqual(result.proxies, [{ name: "香港01" }]);
		assert.deepEqual(group(result, PROXY_GROUPS.SELECT)?.proxies, ["香港01", "DIRECT"]);
	});

	it("无上游 hosts 时不输出 hosts 字段", () => {
		const result = run({}, { proxies: [{ name: "香港01" }] });
		assert.ok(!("hosts" in result));
	});

	it("full=true 时追加完整内核参数", () => {
		const result = run({ full: "true" }, CONFIG);
		assert.equal(result["mixed-port"], 7890);
		assert.equal(result["external-controller"], ":9999");
		assert.equal(result.mode, "rule");
	});

	it("full 默认关闭", () => {
		const result = run({}, CONFIG);
		assert.equal(result["mixed-port"], undefined);
	});

	it("无地区组时三大主组直接使用节点（回归 #64）", () => {
		const result = run({}, { proxies: [{ name: "NodeA" }, { name: "NodeB" }] });

		// 展平后没有 AUTO / FALLBACK 的相互嵌套，也不再生成「手动选择」组。
		assert.deepEqual(group(result, PROXY_GROUPS.SELECT)?.proxies, ["NodeA", "NodeB", "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.AUTO)?.proxies, ["NodeA", "NodeB"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FALLBACK)?.proxies, ["NodeA", "NodeB"]);
		assert.equal(group(result, PROXY_GROUPS.MANUAL), undefined);

		// 服务组也直接使用展平节点，不再引用「选择代理」。
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, ["NodeA", "NodeB", "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FINANCE)?.proxies, ["DIRECT", "NodeA", "NodeB"]);
		// 没有低倍率组时，静态资源组保持正常顺序。
		assert.deepEqual(group(result, PROXY_GROUPS.STATIC_RESOURCES)?.proxies, [
			"NodeA",
			"NodeB",
			"DIRECT",
		]);
	});

	it("默认及显式关闭时保留节点，分组和展平均无低倍率组或引用", () => {
		for (const proxies of [
			[{ name: "香港 0.2x" }],
			[...(CONFIG.proxies ?? []), { name: "香港 0.2x" }],
		]) {
			for (const args of [
				{},
				{ lowcost: "false" },
				{ regex: "true" },
				{ regex: "true", lowcost: "false" },
			]) {
				const result = run(args, { proxies });
				assert.deepEqual(result.proxies, proxies);
				for (const item of result["proxy-groups"] ?? []) {
					assert.notEqual(item.name, PROXY_GROUPS.LOW_COST);
					assert.ok(!item.proxies?.includes(PROXY_GROUPS.LOW_COST));
				}
				assert.deepEqual(
					group(result, PROXY_GROUPS.STATIC_RESOURCES)?.proxies,
					group(result, PROXY_GROUPS.GOOGLE)?.proxies
				);
			}
		}
		assert.equal(group(run({ lowcost: "true" }, CONFIG), PROXY_GROUPS.LOW_COST), undefined);
	});

	it("存在低倍率组时静态资源组优先使用低倍率节点", () => {
		const result = run(
			{ lowcost: "true" },
			{
				proxies: [
					{ name: "香港01" },
					{ name: "香港02" },
					{ name: "美国01" },
					{ name: "美国02" },
					{ name: "香港 0.2x 大流量" },
				],
			}
		);

		assert.deepEqual(group(result, PROXY_GROUPS.STATIC_RESOURCES)?.proxies, [
			PROXY_GROUPS.LOW_COST,
			PROXY_GROUPS.SELECT,
			"香港节点",
			"美国节点",
			PROXY_GROUPS.MANUAL,
			"DIRECT",
		]);
		// 其他服务组仍保持正常顺序，低倍率组只移动一次。
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, [
			PROXY_GROUPS.SELECT,
			"香港节点",
			"美国节点",
			PROXY_GROUPS.LOW_COST,
			PROXY_GROUPS.MANUAL,
			"DIRECT",
		]);
	});

	it("展平模式下静态资源组同样优先使用低倍率节点", () => {
		const result = run(
			{ lowcost: "true" },
			{ proxies: [{ name: "NodeA" }, { name: "NodeB 0.2x 大流量" }] }
		);

		assert.deepEqual(group(result, PROXY_GROUPS.STATIC_RESOURCES)?.proxies, [
			PROXY_GROUPS.LOW_COST,
			"NodeA",
			"NodeB 0.2x 大流量",
			"DIRECT",
		]);
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, [
			"NodeA",
			"NodeB 0.2x 大流量",
			PROXY_GROUPS.LOW_COST,
			"DIRECT",
		]);
	});

	it("空 proxies 时所有代理组都不为空，且展平模式不生成手动选择组", () => {
		const result = run({}, { proxies: [] });
		const groups = result["proxy-groups"] ?? [];

		assert.deepEqual(group(result, PROXY_GROUPS.SELECT)?.proxies, ["DIRECT"]);
		assert.equal(group(result, PROXY_GROUPS.MANUAL), undefined);
		assert.deepEqual(group(result, PROXY_GROUPS.AUTO)?.proxies, ["DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FALLBACK)?.proxies, ["DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, ["DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FINANCE)?.proxies, ["DIRECT"]);

		for (const item of groups) {
			if (item.proxies) {
				assert.ok(item.proxies.length > 0, `${item.name} 不应包含空 proxies`);
			}
		}
	});

	it("全落地时保留落地节点组，前置代理仅包含 DIRECT", () => {
		const result = run({}, { proxies: [{ name: "落地A", "dialer-proxy": "前置代理" }] });

		assert.deepEqual(group(result, PROXY_GROUPS.LANDING)?.proxies, ["落地A"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FRONT_PROXY)?.proxies, ["DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.SELECT)?.proxies, [PROXY_GROUPS.LANDING, "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FALLBACK)?.proxies, [PROXY_GROUPS.LANDING]);
		assert.equal(group(result, PROXY_GROUPS.MANUAL), undefined);
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, [PROXY_GROUPS.LANDING, "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FINANCE)?.proxies, [
			"DIRECT",
			PROXY_GROUPS.LANDING,
		]);
	});

	it("展平 + regex 时前置代理仍显式排除落地节点", () => {
		const result = run(
			{ regex: "true", lowcost: "true" },
			{
				proxies: [
					{ name: "香港01" },
					{ name: "香港02" },
					{ name: "落地A", "dialer-proxy": "前置代理" },
				],
			}
		);

		assert.deepEqual(group(result, PROXY_GROUPS.FRONT_PROXY)?.proxies, [
			"DIRECT",
			"香港01",
			"香港02",
		]);
		assert.equal(group(result, PROXY_GROUPS.SELECT)?.["exclude-filter"], "^(?:落地A)$");
		assert.equal(group(result, PROXY_GROUPS.SELECT)?.["include-all"], true);

		const google = group(result, PROXY_GROUPS.GOOGLE);
		assert.equal(google?.["include-all"], true);
		assert.equal(google?.["exclude-filter"], "^(?:落地A)$");
		assert.deepEqual(google?.proxies, [PROXY_GROUPS.LANDING, PROXY_GROUPS.LOW_COST, "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FINANCE)?.proxies, [
			"DIRECT",
			PROXY_GROUPS.LANDING,
			PROXY_GROUPS.LOW_COST,
		]);
	});

	it("只有台湾时服务组不引用未生成的地区组", () => {
		const result = run({}, { proxies: [{ name: "台湾01" }, { name: "台湾02" }] });
		const allGroupNames = (result["proxy-groups"] ?? []).map((item) => item.name);

		assert.ok(!allGroupNames.includes("台湾节点"));
		assert.deepEqual(group(result, PROXY_GROUPS.BAHAMUT)?.proxies, ["台湾01", "台湾02", "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.BILIBILI)?.proxies, ["DIRECT", "台湾01", "台湾02"]);
	});

	it("服务组按定制顺序展示，新增服务沿用普通候选", () => {
		const result = run({}, CONFIG);
		const names = result["proxy-groups"]?.map((item) => item.name) ?? [];
		assert.deepEqual(names.slice(names.indexOf("静态资源"), names.indexOf("广告拦截")), [
			"静态资源",
			"AI服务",
			"苹果服务",
			"谷歌服务",
			"微软服务",
			"Github",
			"哔哩哔哩",
			"X",
			"Pixiv",
			"Youtube",
			"Twitch",
			"TikTok",
			"Spotify",
			"Telegram",
			"新浪微博",
			"E-Hentai",
			"PikPak网盘",
			"Bybit EU",
			"加密货币",
			"金融服务",
			"Xbox",
			"Netflix",
			"巴哈姆特",
		]);
		for (const name of ["X", "Pixiv", "Bybit EU"]) {
			assert.deepEqual(group(result, name)?.proxies, group(result, PROXY_GROUPS.GOOGLE)?.proxies);
		}
	});

	it("regex=true 时手动选择组使用 include-all，不枚举节点名称", () => {
		const result = run({ regex: "true" }, CONFIG);
		const manual = (result["proxy-groups"] ?? []).find(
			(group) => group.name === PROXY_GROUPS.MANUAL
		);

		assert.equal(manual?.["include-all"], true);
		assert.equal(manual?.proxies, undefined);
	});

	it("regex=false 时手动选择组仍按上游顺序枚举节点名称", () => {
		const result = run({}, CONFIG);
		const manual = (result["proxy-groups"] ?? []).find(
			(group) => group.name === PROXY_GROUPS.MANUAL
		);

		assert.equal(manual?.["include-all"], undefined);
		assert.deepEqual(
			manual?.proxies,
			CONFIG.proxies?.map((node) => node.name)
		);
	});

	it("Tailscale 组隐藏且不进入手动选择列表", () => {
		const result = run(
			{},
			{
				proxies: [
					{ name: "香港01" },
					{ name: "香港02" },
					{ name: "美国01" },
					{ name: "美国02" },
					{ name: "Tailscale出口", type: "tailscale" },
				],
			}
		);

		const tailscale = group(result, PROXY_GROUPS.TAILSCALE);
		assert.equal(tailscale?.hidden, true);
		assert.deepEqual(tailscale?.proxies, ["Tailscale出口"]);

		assert.deepEqual(group(result, PROXY_GROUPS.MANUAL)?.proxies, [
			"香港01",
			"香港02",
			"美国01",
			"美国02",
		]);
	});

	it("展平模式下 Tailscale 节点不进入任何常规选择列表", () => {
		const result = run(
			{},
			{
				proxies: [{ name: "香港01" }, { name: "Tailscale出口", type: "tailscale" }],
			}
		);

		assert.equal(group(result, PROXY_GROUPS.MANUAL), undefined);
		assert.deepEqual(group(result, PROXY_GROUPS.SELECT)?.proxies, ["香港01", "DIRECT"]);
		assert.deepEqual(group(result, PROXY_GROUPS.AUTO)?.proxies, ["香港01"]);
		assert.deepEqual(group(result, PROXY_GROUPS.FALLBACK)?.proxies, ["香港01"]);
		assert.deepEqual(group(result, PROXY_GROUPS.GOOGLE)?.proxies, ["香港01", "DIRECT"]);
		assert.equal(group(result, PROXY_GROUPS.TAILSCALE)?.hidden, true);
	});

	it("regex 分组模式下手动选择组排除 Tailscale", () => {
		const result = run(
			{ regex: "true" },
			{
				proxies: [
					{ name: "香港01" },
					{ name: "香港02" },
					{ name: "美国01" },
					{ name: "美国02" },
					{ name: "Tailscale出口", type: "tailscale" },
				],
			}
		);

		const manual = group(result, PROXY_GROUPS.MANUAL);
		assert.equal(manual?.["include-all"], true);
		assert.equal(manual?.["exclude-filter"], "^(?:Tailscale出口)$");
	});

	it("regex 地区组与低倍率组均排除 Tailscale", () => {
		const result = run(
			{ regex: "true", lowcost: "true" },
			{
				proxies: [
					{ name: "香港01" },
					{ name: "香港02" },
					{ name: "美国01" },
					{ name: "美国02" },
					{ name: "美国-Tailscale 低倍率", type: "tailscale" },
				],
			}
		);

		assert.equal(
			group(result, "美国节点")?.["exclude-filter"],
			"美属|亚美尼亚|圣多美|普林西比|^(?:美国-Tailscale 低倍率)$"
		);
		assert.equal(
			group(result, PROXY_GROUPS.LOW_COST)?.["exclude-filter"],
			"^(?:美国-Tailscale 低倍率)$"
		);
	});

	it("regex 展平模式同时排除落地节点与 Tailscale", () => {
		const result = run(
			{ regex: "true" },
			{
				proxies: [
					{ name: "香港01" },
					{ name: "落地A", "dialer-proxy": "前置代理" },
					{ name: "Tailscale出口", type: "tailscale" },
				],
			}
		);

		const expected = "^(?:落地A|Tailscale出口)$";
		assert.equal(group(result, PROXY_GROUPS.SELECT)?.["exclude-filter"], expected);
		assert.equal(group(result, PROXY_GROUPS.GOOGLE)?.["exclude-filter"], expected);
		assert.equal(group(result, PROXY_GROUPS.TAILSCALE)?.hidden, true);
	});

	it("引用同一份规则集与 Geo 数据源", () => {
		const result = run({}, CONFIG);
		const providers = result["rule-providers"] ?? {};
		assert.ok(!("SogouInput" in providers));
		assert.equal(providers.Weibo, ruleSets.Weibo);
		assert.equal(result["geodata-mode"], true);
		assert.ok(result["geox-url"]?.geoip);
	});

	it("adblock=0 时广告拦截组隐藏", () => {
		const result = run({ adblock: "0" }, CONFIG);
		assert.equal(group(result, PROXY_GROUPS.AD_BLOCK)?.hidden, true);
	});

	it("adblock>0 时广告拦截组可见", () => {
		const result = run({ adblock: "2" }, CONFIG);
		assert.equal(group(result, PROXY_GROUPS.AD_BLOCK)?.hidden, undefined);
	});

	it("adblock=0 时 rule-providers 不包含广告规则集", () => {
		const result = run({ adblock: "0" }, CONFIG);
		const providers = result["rule-providers"] ?? {};
		assert.ok(!("ADBlock" in providers));
		assert.ok(!("AdditionalFilter" in providers));
	});

	it("adblock=1 时 ADBlock 指向 adrules.top", () => {
		const result = run({ adblock: "1" }, CONFIG);
		const providers = result["rule-providers"] ?? {};
		assert.equal(providers.ADBlock?.url, "https://adrules.top/adrules-mihomo.mrs");
		assert.equal(providers.ADBlock?.format, "mrs");
		assert.ok("AdditionalFilter" in providers);
	});

	it("adblock=2 时 ADBlock 使用默认的 217heidai 规则集", () => {
		const result = run({ adblock: "2" }, CONFIG);
		const providers = result["rule-providers"] ?? {};
		assert.equal(providers.ADBlock, ruleSets.ADBlock);
		assert.ok("AdditionalFilter" in providers);
	});

	it("adblock=3 时 ADBlock 指向 AWAvenue", () => {
		const result = run({ adblock: "3" }, CONFIG);
		const providers = result["rule-providers"] ?? {};
		assert.match(providers.ADBlock?.url ?? "", /AWAvenue-Ads-Rule/);
		assert.equal(providers.ADBlock?.format, "mrs");
		assert.ok("AdditionalFilter" in providers);
	});

	it("非 regex 模式下 Weibo 组不使用 include-all", () => {
		const result = run({}, CONFIG);
		const weibo = group(result, PROXY_GROUPS.WEIBO);
		assert.equal(weibo?.["include-all"], undefined);
		assert.ok(weibo?.proxies !== undefined);
		assert.ok(weibo?.proxies?.length);
	});

	it("regex 模式下 Weibo 组使用 include-all", () => {
		const result = run({ regex: "true" }, CONFIG);
		const weibo = group(result, PROXY_GROUPS.WEIBO);
		assert.equal(weibo?.["include-all"], true);
	});
});
