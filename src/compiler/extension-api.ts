import type {
  SourceLocation, XmlAttribute, XmlChild, XmlElement,
} from "../language/xml.js";

type Located = { readonly location?: Readonly<SourceLocation> };

type ReadonlyXml<T> = T extends Located ? Readonly<Omit<T, "location">> & Located : never;

export type ExtensionAttribute = ReadonlyXml<XmlAttribute>;
export type ExtensionChild = ExtensionNode | ReadonlyXml<Exclude<XmlChild, XmlElement>>;

export type ExtensionNode = Located & {
  readonly type: "element";
  readonly name: string;
  readonly attributes: readonly ExtensionAttribute[];
  readonly children: readonly ExtensionChild[];
};

export type ExtensionSource = Located & { readonly sourcePath: string };

export type TagTransformer = (
  node: ExtensionNode, source: ExtensionSource,
) => ExtensionNode | readonly ExtensionNode[];

export type AttributeTransformer = (
  node: ExtensionNode, source: ExtensionSource & { readonly attribute: ExtensionAttribute },
) => ExtensionNode | { readonly node: ExtensionNode; readonly remove?: readonly string[] };

export type AttributeExtension = {
  readonly tag: string;
  readonly name: string;
  readonly transform: AttributeTransformer;
};

export type ExtensionModule = {
  readonly tags?: Readonly<Record<string, TagTransformer>>;
  readonly attributes?: readonly AttributeExtension[];
};
