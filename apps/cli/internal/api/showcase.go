package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
)

type TenantShowcaseProfile struct {
	TenantID    string `json:"tenant_id,omitempty"`
	Handle      string `json:"handle"`
	DisplayName string `json:"display_name"`
	Bio         string `json:"bio,omitempty"`
	AvatarS3Key string `json:"avatar_s3_key,omitempty"`
	AvatarURL   string `json:"avatar_url,omitempty"`
	BannerS3Key string `json:"banner_s3_key,omitempty"`
	BannerURL   string `json:"banner_url,omitempty"`
	WebsiteURL  string `json:"website_url,omitempty"`
	AccentColor string `json:"accent_color,omitempty"`
	PublicURL   string `json:"public_url,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
	UpdatedAt   string `json:"updated_at,omitempty"`
}

type ShowcaseMediaItem struct {
	MediaID     string `json:"media_id"`
	Kind        string `json:"kind"`
	Title       string `json:"title,omitempty"`
	Caption     string `json:"caption,omitempty"`
	S3Key       string `json:"s3_key,omitempty"`
	URL         string `json:"url,omitempty"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	Order       int    `json:"order"`
	Status      string `json:"status,omitempty"`
	UploadedBy  string `json:"uploaded_by,omitempty"`
	CreatedAt   string `json:"created_at,omitempty"`
}

type ShowcaseReleaseItem struct {
	ReleaseID     string `json:"release_id"`
	Version       string `json:"version"`
	Platform      string `json:"platform"`
	Label         string `json:"label,omitempty"`
	Filename      string `json:"filename"`
	S3Key         string `json:"s3_key,omitempty"`
	DownloadURL   string `json:"download_url,omitempty"`
	ContentType   string `json:"content_type"`
	SizeBytes     int64  `json:"size_bytes"`
	SHA256        string `json:"sha256,omitempty"`
	ReleaseNotes  string `json:"release_notes,omitempty"`
	DownloadCount int    `json:"download_count"`
	Status        string `json:"status,omitempty"`
	UploadedBy    string `json:"uploaded_by,omitempty"`
	CreatedAt     string `json:"created_at,omitempty"`
}

type ShowcasePost struct {
	PostID       string   `json:"post_id"`
	Slug         string   `json:"slug"`
	Title        string   `json:"title"`
	BodyMarkdown string   `json:"body_markdown"`
	Status       string   `json:"status"`
	CoverMediaID string   `json:"cover_media_id,omitempty"`
	CoverURL     string   `json:"cover_url,omitempty"`
	Tags         []string `json:"tags"`
	AuthorLabel  string   `json:"author_label,omitempty"`
	UploadedBy   string   `json:"uploaded_by,omitempty"`
	PublishedAt  string   `json:"published_at,omitempty"`
	CreatedAt    string   `json:"created_at,omitempty"`
	UpdatedAt    string   `json:"updated_at,omitempty"`
}

type ProjectShowcaseRecord struct {
	TenantID            string                `json:"tenant_id,omitempty"`
	ProjectID           string                `json:"project_id"`
	ProjectName         string                `json:"project_name,omitempty"`
	Slug                string                `json:"slug"`
	Published           bool                  `json:"published"`
	AgentPublishMode    string                `json:"agent_publish_mode,omitempty"`
	Title               string                `json:"title"`
	Tagline             string                `json:"tagline,omitempty"`
	DescriptionMarkdown string                `json:"description_markdown,omitempty"`
	Tags                []string              `json:"tags"`
	CoverMediaID        string                `json:"cover_media_id,omitempty"`
	CoverURL            string                `json:"cover_url,omitempty"`
	Media               []ShowcaseMediaItem   `json:"media"`
	Releases            []ShowcaseReleaseItem `json:"releases"`
	Posts               []ShowcasePost        `json:"posts,omitempty"`
	PublishedAt         string                `json:"published_at,omitempty"`
	CreatedAt           string                `json:"created_at,omitempty"`
	UpdatedAt           string                `json:"updated_at,omitempty"`
}

type ShowcaseOverviewResponse struct {
	Profile   TenantShowcaseProfile   `json:"profile"`
	PublicURL string                  `json:"public_url"`
	Projects  []ProjectShowcaseRecord `json:"projects"`
}

type UpdateShowcaseProfileRequest struct {
	Handle      string  `json:"handle,omitempty"`
	DisplayName *string `json:"display_name,omitempty"`
	Bio         *string `json:"bio,omitempty"`
	WebsiteURL  *string `json:"website_url,omitempty"`
	AvatarURL   *string `json:"avatar_url,omitempty"`
	AccentColor *string `json:"accent_color,omitempty"`
}

type UpdateShowcaseProfileResponse struct {
	Profile   TenantShowcaseProfile `json:"profile"`
	PublicURL string                `json:"public_url"`
}

type PresignProfileAssetRequest struct {
	Slot        string `json:"slot"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
}

type RegisterProfileAssetRequest struct {
	Slot        string `json:"slot"`
	S3Key       string `json:"s3_key"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
}

type UpsertProjectShowcaseRequest struct {
	Published           *bool    `json:"published,omitempty"`
	AgentPublishMode    string   `json:"agent_publish_mode,omitempty"`
	Slug                string   `json:"slug,omitempty"`
	Title               *string  `json:"title,omitempty"`
	Tagline             *string  `json:"tagline,omitempty"`
	DescriptionMarkdown *string  `json:"description_markdown,omitempty"`
	Tags                []string `json:"tags,omitempty"`
	CoverMediaID        string   `json:"cover_media_id,omitempty"`
}

type PresignShowcaseMediaRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Kind        string `json:"kind,omitempty"`
}

type PresignShowcaseReleaseRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Version     string `json:"version"`
	Platform    string `json:"platform"`
}

type ShowcasePresignResponse struct {
	UploadURL        string `json:"upload_url"`
	S3Key            string `json:"s3_key"`
	MediaID          string `json:"media_id,omitempty"`
	ReleaseID        string `json:"release_id,omitempty"`
	Slot             string `json:"slot,omitempty"`
	ContentType      string `json:"content_type,omitempty"`
	ExpiresInSeconds int    `json:"expires_in_seconds,omitempty"`
	ExpiresInSec     int    `json:"expires_in_sec,omitempty"`
}

type RegisterShowcaseMediaRequest struct {
	MediaID     string `json:"media_id,omitempty"`
	Kind        string `json:"kind"`
	S3Key       string `json:"s3_key"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	Title       string `json:"title,omitempty"`
	Caption     string `json:"caption,omitempty"`
	SetCover    bool   `json:"set_as_cover,omitempty"`
}

type RegisterShowcaseMediaResponse struct {
	Media    ShowcaseMediaItem      `json:"media"`
	Showcase *ProjectShowcaseRecord `json:"showcase,omitempty"`
}

type UpdateShowcaseMediaRequest struct {
	Status     string  `json:"status,omitempty"`
	Title      *string `json:"title,omitempty"`
	Caption    *string `json:"caption,omitempty"`
	SetAsCover *bool   `json:"set_as_cover,omitempty"`
}

type RegisterShowcaseReleaseRequest struct {
	ReleaseID    string `json:"release_id,omitempty"`
	Version      string `json:"version"`
	Platform     string `json:"platform"`
	Label        string `json:"label,omitempty"`
	Filename     string `json:"filename"`
	S3Key        string `json:"s3_key"`
	ContentType  string `json:"content_type"`
	SizeBytes    int64  `json:"size_bytes"`
	SHA256       string `json:"sha256,omitempty"`
	ReleaseNotes string `json:"release_notes,omitempty"`
}

type RegisterShowcaseReleaseResponse struct {
	Release  ShowcaseReleaseItem    `json:"release"`
	Showcase *ProjectShowcaseRecord `json:"showcase,omitempty"`
}

type UpdateShowcaseReleaseRequest struct {
	Status       string  `json:"status,omitempty"`
	Label        *string `json:"label,omitempty"`
	ReleaseNotes *string `json:"release_notes,omitempty"`
}

type CreateShowcasePostRequest struct {
	Title        string   `json:"title"`
	Slug         string   `json:"slug,omitempty"`
	BodyMarkdown string   `json:"body_markdown"`
	Status       string   `json:"status,omitempty"`
	CoverMediaID string   `json:"cover_media_id,omitempty"`
	Tags         []string `json:"tags,omitempty"`
	AuthorLabel  string   `json:"author_label,omitempty"`
}

type UpdateShowcasePostRequest struct {
	Title        *string  `json:"title,omitempty"`
	Slug         *string  `json:"slug,omitempty"`
	BodyMarkdown *string  `json:"body_markdown,omitempty"`
	Status       string   `json:"status,omitempty"`
	CoverMediaID *string  `json:"cover_media_id,omitempty"`
	Tags         []string `json:"tags,omitempty"`
	AuthorLabel  *string  `json:"author_label,omitempty"`
}

type ShowcasePostMutationResponse struct {
	Post     ShowcasePost           `json:"post"`
	Showcase *ProjectShowcaseRecord `json:"showcase,omitempty"`
}

func decodeProjectShowcaseResponse(raw json.RawMessage, fallbackProjectID string) (*ProjectShowcaseRecord, error) {
	var wrapper struct {
		ProjectID   string                 `json:"project_id"`
		ProjectName string                 `json:"project_name"`
		Name        string                 `json:"name"`
		Showcase    *ProjectShowcaseRecord `json:"showcase"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && (wrapper.Showcase != nil || wrapper.ProjectID != "") {
		if wrapper.Showcase != nil {
			rec := *wrapper.Showcase
			if rec.ProjectID == "" {
				rec.ProjectID = firstNonEmpty(wrapper.ProjectID, fallbackProjectID)
			}
			if rec.ProjectName == "" {
				rec.ProjectName = firstNonEmpty(wrapper.ProjectName, wrapper.Name)
			}
			return &rec, nil
		}
		// Check if raw itself was a flat ProjectShowcaseRecord
		var flat ProjectShowcaseRecord
		if err := json.Unmarshal(raw, &flat); err == nil && (flat.Slug != "" || flat.Title != "" || len(flat.Media) > 0 || len(flat.Releases) > 0 || len(flat.Posts) > 0) {
			if flat.ProjectID == "" {
				flat.ProjectID = fallbackProjectID
			}
			return &flat, nil
		}
		return &ProjectShowcaseRecord{
			ProjectID:   firstNonEmpty(wrapper.ProjectID, fallbackProjectID),
			ProjectName: firstNonEmpty(wrapper.ProjectName, wrapper.Name),
			Title:       firstNonEmpty(wrapper.ProjectName, wrapper.Name, fallbackProjectID),
		}, nil
	}
	var rec ProjectShowcaseRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, fmt.Errorf("decode showcase project: %w", err)
	}
	if rec.ProjectID == "" {
		rec.ProjectID = fallbackProjectID
	}
	return &rec, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func (c *Client) GetShowcaseOverview(ctx context.Context) (*ShowcaseOverviewResponse, error) {
	var raw struct {
		Profile   TenantShowcaseProfile `json:"profile"`
		PublicURL string                `json:"public_url"`
		Projects  []json.RawMessage     `json:"projects"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/showcase", nil, &raw); err != nil {
		return nil, err
	}
	projects := make([]ProjectShowcaseRecord, 0, len(raw.Projects))
	for _, item := range raw.Projects {
		var envelope struct {
			ProjectID   string                 `json:"project_id"`
			Name        string                 `json:"name"`
			Description string                 `json:"description"`
			Showcase    *ProjectShowcaseRecord `json:"showcase"`
		}
		if err := json.Unmarshal(item, &envelope); err == nil && (envelope.Showcase != nil || envelope.Name != "") {
			if envelope.Showcase != nil {
				rec := *envelope.Showcase
				if rec.ProjectID == "" {
					rec.ProjectID = envelope.ProjectID
				}
				if rec.ProjectName == "" {
					rec.ProjectName = envelope.Name
				}
				projects = append(projects, rec)
				continue
			}
			projects = append(projects, ProjectShowcaseRecord{
				ProjectID:   envelope.ProjectID,
				ProjectName: envelope.Name,
				Title:       envelope.Name,
				Tagline:     envelope.Description,
				Published:   false,
			})
			continue
		}
		var flat ProjectShowcaseRecord
		if err := json.Unmarshal(item, &flat); err == nil {
			projects = append(projects, flat)
		}
	}
	return &ShowcaseOverviewResponse{
		Profile:   raw.Profile,
		PublicURL: raw.PublicURL,
		Projects:  projects,
	}, nil
}

func (c *Client) GetProjectShowcase(ctx context.Context, projectID string) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s", url.PathEscape(projectID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return nil, err
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}

func (c *Client) UpdateShowcaseProfile(ctx context.Context, req UpdateShowcaseProfileRequest) (*UpdateShowcaseProfileResponse, error) {
	var resp UpdateShowcaseProfileResponse
	if err := c.doJSON(ctx, http.MethodPatch, "/api/v1/showcase/profile", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) PresignProfileAsset(ctx context.Context, req PresignProfileAssetRequest) (*ShowcasePresignResponse, error) {
	var resp ShowcasePresignResponse
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/showcase/profile/assets/presign", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) RegisterProfileAsset(ctx context.Context, req RegisterProfileAssetRequest) (*UpdateShowcaseProfileResponse, error) {
	var resp UpdateShowcaseProfileResponse
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/showcase/profile/assets", req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) DeleteProfileAsset(ctx context.Context, slot string) (*UpdateShowcaseProfileResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/profile/assets/%s", url.PathEscape(slot))
	var resp UpdateShowcaseProfileResponse
	if err := c.doJSON(ctx, http.MethodDelete, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) UpsertProjectShowcase(ctx context.Context, projectID string, req UpsertProjectShowcaseRequest) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s", url.PathEscape(projectID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPut, path, req, &raw); err != nil {
		return nil, err
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}

func (c *Client) PresignShowcaseMedia(ctx context.Context, projectID string, req PresignShowcaseMediaRequest) (*ShowcasePresignResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/media/presign", url.PathEscape(projectID))
	var resp ShowcasePresignResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) RegisterShowcaseMedia(ctx context.Context, projectID string, req RegisterShowcaseMediaRequest) (*RegisterShowcaseMediaResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/media", url.PathEscape(projectID))
	var resp RegisterShowcaseMediaResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ReorderShowcaseMedia(ctx context.Context, projectID string, mediaIDs []string) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/media/order", url.PathEscape(projectID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPut, path, map[string]any{"media_ids": mediaIDs}, &raw); err != nil {
		return nil, err
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}

func (c *Client) UpdateShowcaseMedia(ctx context.Context, projectID, mediaID string, req UpdateShowcaseMediaRequest) (*RegisterShowcaseMediaResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/media/%s", url.PathEscape(projectID), url.PathEscape(mediaID))
	var resp RegisterShowcaseMediaResponse
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) DeleteShowcaseMedia(ctx context.Context, projectID, mediaID string) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/media/%s", url.PathEscape(projectID), url.PathEscape(mediaID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodDelete, path, nil, &raw); err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return &ProjectShowcaseRecord{ProjectID: projectID}, nil
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}

func (c *Client) PresignShowcaseRelease(ctx context.Context, projectID string, req PresignShowcaseReleaseRequest) (*ShowcasePresignResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/releases/presign", url.PathEscape(projectID))
	var resp ShowcasePresignResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) RegisterShowcaseRelease(ctx context.Context, projectID string, req RegisterShowcaseReleaseRequest) (*RegisterShowcaseReleaseResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/releases", url.PathEscape(projectID))
	var resp RegisterShowcaseReleaseResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) UpdateShowcaseRelease(ctx context.Context, projectID, releaseID string, req UpdateShowcaseReleaseRequest) (*RegisterShowcaseReleaseResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/releases/%s", url.PathEscape(projectID), url.PathEscape(releaseID))
	var resp RegisterShowcaseReleaseResponse
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) DeleteShowcaseRelease(ctx context.Context, projectID, releaseID string) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/releases/%s", url.PathEscape(projectID), url.PathEscape(releaseID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodDelete, path, nil, &raw); err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return &ProjectShowcaseRecord{ProjectID: projectID}, nil
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}

func (c *Client) ListShowcasePosts(ctx context.Context, projectID string) ([]ShowcasePost, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/posts", url.PathEscape(projectID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return nil, err
	}
	var wrapped struct {
		Posts []ShowcasePost `json:"posts"`
	}
	if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Posts != nil {
		return wrapped.Posts, nil
	}
	var list []ShowcasePost
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, fmt.Errorf("decode showcase posts: %w", err)
	}
	return list, nil
}

func (c *Client) CreateShowcasePost(ctx context.Context, projectID string, req CreateShowcasePostRequest) (*ShowcasePostMutationResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/posts", url.PathEscape(projectID))
	var resp ShowcasePostMutationResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) UpdateShowcasePost(ctx context.Context, projectID, postID string, req UpdateShowcasePostRequest) (*ShowcasePostMutationResponse, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/posts/%s", url.PathEscape(projectID), url.PathEscape(postID))
	var resp ShowcasePostMutationResponse
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) DeleteShowcasePost(ctx context.Context, projectID, postID string) (*ProjectShowcaseRecord, error) {
	path := fmt.Sprintf("/api/v1/showcase/projects/%s/posts/%s", url.PathEscape(projectID), url.PathEscape(postID))
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodDelete, path, nil, &raw); err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return &ProjectShowcaseRecord{ProjectID: projectID}, nil
	}
	return decodeProjectShowcaseResponse(raw, projectID)
}
