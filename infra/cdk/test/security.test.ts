import { App, type StackProps } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import type { CfnSecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { describe, expect, it } from 'vitest';
import { TheDropStack } from '../lib/the-drop-stack';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- raw CloudFormation JSON

interface Synth {
  template: Template;
  resources: Record<string, Json>;
  mappings: Record<string, Json>;
  parameters: Record<string, Json>;
  apiSgId: string;
  dbSgId: string;
}

function synth(envName: 'dev' | 'prod'): Synth {
  const app = new App();
  const stack = new TheDropStack(app, `TheDropStack-${envName}`, { envName });
  const template = Template.fromStack(stack);
  const json = template.toJSON();
  const sgId = (name: string): string => {
    const network = stack.node.findChild('Network');
    const group = network.node.findChild(name).node.defaultChild as CfnSecurityGroup;
    return stack.getLogicalId(group);
  };
  return {
    template,
    resources: json.Resources ?? {},
    mappings: json.Mappings ?? {},
    parameters: json.Parameters ?? {},
    apiSgId: sgId('ApiSecurityGroup'),
    dbSgId: sgId('DatabaseSecurityGroup'),
  };
}

const groupIdOf = (id: string): Json => ({ 'Fn::GetAtt': [id, 'GroupId'] });

interface Rule {
  groupId: string;
  rule: Json;
}

// Every ingress rule in the template: inline on a group, or a standalone
// AWS::EC2::SecurityGroupIngress (CDK emits one for a token peer such as a prefix list).
function ingressRules(s: Synth): Rule[] {
  const rules: Rule[] = [];
  for (const [id, res] of Object.entries(s.resources)) {
    if (res.Type === 'AWS::EC2::SecurityGroup') {
      for (const rule of res.Properties?.SecurityGroupIngress ?? []) {
        rules.push({ groupId: id, rule });
      }
    } else if (res.Type === 'AWS::EC2::SecurityGroupIngress') {
      const group = res.Properties.GroupId;
      const target = group?.['Fn::GetAtt']?.[0] ?? group?.Ref;
      if (typeof target !== 'string') throw new Error(`Unresolvable GroupId on ${id}`);
      rules.push({ groupId: target, rule: res.Properties });
    }
  }
  return rules;
}

function rulesFor(s: Synth, groupId: string): Json[] {
  return ingressRules(s)
    .filter((r) => r.groupId === groupId)
    .map(({ rule }) => {
      const { Description, GroupId, ...rest } = rule; // eslint-disable-line @typescript-eslint/no-unused-vars
      return rest;
    });
}

function environment(s: Synth): Json {
  const envs = Object.values(s.resources).filter(
    (r) => r.Type === 'AWS::ElasticBeanstalk::Environment',
  );
  expect(envs).toHaveLength(1);
  return envs[0]!;
}

function environmentId(s: Synth): string {
  const ids = Object.keys(s.resources).filter(
    (id) => s.resources[id]!.Type === 'AWS::ElasticBeanstalk::Environment',
  );
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

function option(s: Synth, namespace: string, optionName: string): unknown[] {
  const settings: Json[] = environment(s).Properties.OptionSettings;
  return settings
    .filter((o) => o.Namespace === namespace && o.OptionName === optionName)
    .map((o) => o.Value);
}

function distributions(s: Synth): Json[] {
  return Object.values(s.resources).filter((r) => r.Type === 'AWS::CloudFront::Distribution');
}

function apiOrigin(s: Synth): Json {
  const dists = distributions(s);
  expect(dists).toHaveLength(1);
  const custom = (dists[0]!.Properties.DistributionConfig.Origins as Json[]).filter(
    (o) => o.CustomOriginConfig !== undefined,
  );
  expect(custom).toHaveLength(1);
  return custom[0]!;
}

const prod = synth('prod');
const dev = synth('dev');

const PREFIX_LISTS = {
  'us-east-1': { prefixListId: 'pl-3b927c52' },
  'us-east-2': { prefixListId: 'pl-b6a144df' },
};

describe('origin lockdown', () => {
  it('C1: prod API group admits only the CloudFront prefix list on tcp 80', () => {
    const mappingNames = Object.keys(prod.mappings);
    expect(mappingNames).toHaveLength(1);
    expect(rulesFor(prod, prod.apiSgId)).toEqual([
      {
        IpProtocol: 'tcp',
        FromPort: 80,
        ToPort: 80,
        SourcePrefixListId: {
          'Fn::FindInMap': [mappingNames[0], { Ref: 'AWS::Region' }, 'prefixListId'],
        },
      },
    ]);
  });

  it('C2: prod prefix-list mapping holds exactly us-east-1 and us-east-2', () => {
    expect(Object.values(prod.mappings)).toEqual([PREFIX_LISTS]);
  });

  it('C3: dev API group admits only tcp 80 from anywhere', () => {
    expect(rulesFor(dev, dev.apiSgId)).toEqual([
      { IpProtocol: 'tcp', FromPort: 80, ToPort: 80, CidrIp: '0.0.0.0/0' },
    ]);
    expect(dev.mappings).toEqual({});
  });

  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)('C4: %s has no world-open or SSH ingress beyond dev API port 80', (name, s) => {
    for (const { groupId, rule } of ingressRules(s)) {
      const proto = String(rule.IpProtocol);
      const from = rule.FromPort ?? 0;
      const to = rule.ToPort ?? 65535;
      const allPorts = proto === '-1';
      const touchesSsh = allPorts || (from <= 22 && 22 <= to);
      expect(touchesSsh, `${groupId} exposes port 22: ${JSON.stringify(rule)}`).toBe(false);

      const world = rule.CidrIp === '0.0.0.0/0' || rule.CidrIpv6 === '::/0';
      if (!world) continue;
      const allowed =
        name === 'dev' && groupId === s.apiSgId && proto === 'tcp' && from === 80 && to === 80;
      expect(allowed, `${groupId} is open to the world: ${JSON.stringify(rule)}`).toBe(true);
    }
  });

  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)('C5: %s EB instance gets exactly the API security group', (_name, s) => {
    expect(option(s, 'aws:autoscaling:launchconfiguration', 'SecurityGroups')).toEqual([
      groupIdOf(s.apiSgId),
    ]);
  });

  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)('C6: %s drops the EB default instance group', (_name, s) => {
    expect(
      option(s, 'aws:autoscaling:launchconfiguration', 'DisableDefaultEC2SecurityGroup'),
    ).toEqual(['true']);
  });

  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)('C7: %s RDS admits the same group the instance uses', (_name, s) => {
    const attached = option(s, 'aws:autoscaling:launchconfiguration', 'SecurityGroups');
    const dbRules = rulesFor(s, s.dbSgId);
    expect(dbRules).toHaveLength(1);
    expect(dbRules[0]).toMatchObject({ IpProtocol: 'tcp', FromPort: 5432, ToPort: 5432 });
    expect([dbRules[0]!.SourceSecurityGroupId]).toEqual(attached);
  });
});

describe('proxy hops and distribution', () => {
  const hops = (s: Synth) =>
    option(s, 'aws:elasticbeanstalk:application:environment', 'TRUST_PROXY_HOPS');

  it('C8: prod trusts 2 hops with one distribution; dev trusts 1 with none', () => {
    expect(hops(prod)).toEqual(['2']);
    expect(distributions(prod)).toHaveLength(1);
    expect(hops(dev)).toEqual(['1']);
    expect(distributions(dev)).toHaveLength(0);
  });

  it('C9: prod API origin carries X-Origin-Verify from the String SSM parameter', () => {
    const headers = apiOrigin(prod).OriginCustomHeaders as Json[];
    expect(headers).toHaveLength(1);
    expect(headers[0]!.HeaderName).toBe('X-Origin-Verify');
    const ref = headers[0]!.HeaderValue?.Ref;
    expect(typeof ref).toBe('string');
    expect(prod.parameters[ref]).toMatchObject({
      Type: 'AWS::SSM::Parameter::Value<String>',
      Default: '/the-drop/prod/origin-secret',
    });
  });

  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)('C15: %s container gets AWS_REGION from the stack region', (_name, s) => {
    // The SDK clients read the region only from AWS_REGION. The stack names no region, so the
    // value is the pseudo-parameter and CloudFormation resolves it to the deploy region.
    expect(option(s, 'aws:elasticbeanstalk:application:environment', 'AWS_REGION')).toEqual([
      { Ref: 'AWS::Region' },
    ]);
  });

  it('C10: prod distribution has IPv6 off', () => {
    const config = distributions(prod)[0]!.Properties.DistributionConfig;
    expect(config.IPV6Enabled).toBe(false);
  });

  it('C11: prod API origin hostname is built from the environment CNAMEPrefix', () => {
    const prefix = environment(prod).Properties.CNAMEPrefix;
    expect(typeof prefix).toBe('string');
    expect(apiOrigin(prod).DomainName).toEqual({
      'Fn::Join': ['', [`${prefix}.`, { Ref: 'AWS::Region' }, '.elasticbeanstalk.com']],
    });
  });

  it('C12: prod has no Lambda and no custom resource', () => {
    const types = Object.values(prod.resources).map((r) => r.Type as string);
    expect(types.filter((t) => t === 'AWS::Lambda::Function' || t.startsWith('Custom::'))).toEqual(
      [],
    );
  });

  it('C13: prod distribution is deleted before the EB environment', () => {
    expect(distributions(prod)[0]!.DependsOn).toContain(environmentId(prod));
  });
});

describe('stack protection', () => {
  it('C14: prod has termination protection, even if a caller turns it off; dev does not', () => {
    const terminationProtection = (envName: 'dev' | 'prod', props: StackProps = {}) =>
      new TheDropStack(new App(), `TheDropStack-${envName}`, { ...props, envName })
        .terminationProtection;

    expect(terminationProtection('prod')).toBe(true);
    expect(terminationProtection('prod', { terminationProtection: false })).toBe(true);
    expect(terminationProtection('dev')).toBe(false);
  });
});

function resourcesOfType(s: Synth, type: string): Json[] {
  return Object.values(s.resources).filter((r) => r.Type === type);
}

function apiRepository(s: Synth): { id: string; res: Json } {
  const ids = Object.keys(s.resources).filter(
    (id) => s.resources[id]!.Type === 'AWS::ECR::Repository',
  );
  expect(ids).toHaveLength(1);
  return { id: ids[0]!, res: s.resources[ids[0]!]! };
}

// Every statement in the policies attached to the EB instance role.
function instanceRoleStatements(s: Synth): Json[] {
  const roleId = Object.keys(s.resources).find(
    (id) =>
      s.resources[id]!.Type === 'AWS::IAM::Role' &&
      JSON.stringify(s.resources[id]!.Properties.AssumeRolePolicyDocument).includes(
        'ec2.amazonaws.com',
      ),
  );
  expect(roleId).toBeDefined();
  return resourcesOfType(s, 'AWS::IAM::Policy')
    .filter((p) => (p.Properties.Roles as Json[]).some((r) => r.Ref === roleId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as Json[]);
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

const ecrStatements = (s: Synth): Json[] =>
  instanceRoleStatements(s).filter((st) =>
    asArray(st.Action).some((a) => String(a).startsWith('ecr:')),
  );

describe('API image repository', () => {
  it.each([
    ['prod', prod],
    ['dev', dev],
  ] as const)(
    'C16: %s repository scans on push, has immutable tags and default encryption',
    (name, s) => {
      const { res } = apiRepository(s);
      expect(res.Properties.RepositoryName).toBe(`the-drop-api-${name}`);
      expect(res.Properties.ImageScanningConfiguration).toEqual({ ScanOnPush: true });
      expect(res.Properties.ImageTagMutability).toBe('IMMUTABLE');
      // No KMS key: the default AES256 encryption, which costs nothing.
      expect(res.Properties.EncryptionConfiguration).toBeUndefined();
      expect(res.DeletionPolicy).toBe('Retain');
    },
  );

  it('C17: the repository keeps the newest 20 images', () => {
    const policy = JSON.parse(
      apiRepository(prod).res.Properties.LifecyclePolicy.LifecyclePolicyText,
    );
    expect(policy.rules).toHaveLength(1);
    expect(policy.rules[0].selection).toMatchObject({
      countType: 'imageCountMoreThan',
      countNumber: 20,
    });
    expect(policy.rules[0].action).toEqual({ type: 'expire' });
  });

  it('C18: the instance role can pull from the repository and nothing else in ECR', () => {
    const allowed = new Set<string>();
    for (const st of ecrStatements(prod)) {
      expect(st.Effect).toBe('Allow');
      asArray(st.Action).forEach((a) => allowed.add(String(a)));
    }
    expect([...allowed].sort()).toEqual([
      'ecr:BatchCheckLayerAvailability',
      'ecr:BatchGetImage',
      'ecr:DescribeRepositories',
      'ecr:GetAuthorizationToken',
      'ecr:GetDownloadUrlForLayer',
      'ecr:GetRepositoryPolicy',
      'ecr:ListImages',
    ]);
  });

  it('C19: the pull actions are scoped to the repository; only the token call is on *', () => {
    const repoArn = { 'Fn::GetAtt': [apiRepository(prod).id, 'Arn'] };
    for (const st of ecrStatements(prod)) {
      const actions = asArray(st.Action);
      if (actions.includes('ecr:GetAuthorizationToken')) {
        expect(actions).toEqual(['ecr:GetAuthorizationToken']);
        expect(st.Resource).toBe('*');
      } else {
        expect(st.Resource).toEqual(repoArn);
      }
    }
  });

  it('C20: no role or policy in the stack can push images', () => {
    const push = /ecr:(PutImage|InitiateLayerUpload|UploadLayerPart|CompleteLayerUpload|\*)/;
    expect(JSON.stringify(resourcesOfType(prod, 'AWS::IAM::Policy'))).not.toMatch(push);
    expect(JSON.stringify(resourcesOfType(prod, 'AWS::ECR::Repository'))).not.toMatch(push);
  });

  it('C21: the repository URI is a stack output', () => {
    const out = prod.template.toJSON().Outputs as Json;
    const uri = Object.entries(out).find(([k]) => k.includes('ApiRepositoryUri'));
    expect(uri).toBeDefined();
    expect(JSON.stringify(uri![1])).toContain('.dkr.ecr.');
  });
});
